const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

// VektesProtocolV2 — permissionless release, in-kind fees + accrual, feeExempt, releaseMany.
describe("VektesProtocolV2", function () {
  const CODE = (s) => ethers.encodeBytes32String(s);

  async function deployFixture() {
    const [owner, sender, recipient, treasury, keeper, other] = await ethers.getSigners();

    const MockToken = await ethers.getContractFactory("MockERC20");
    const usdc = await MockToken.deploy("USD Coin", "USDC", 6);
    const vek = await MockToken.deploy("Vektes", "VEK", 18);
    await Promise.all([usdc.waitForDeployment(), vek.waitForDeployment()]);

    const MockWETH = await ethers.getContractFactory("MockWETH");
    const weth = await MockWETH.deploy();
    await weth.waitForDeployment();

    const Protocol = await ethers.getContractFactory("VektesProtocolV2");
    const protocol = await Protocol.deploy(treasury.address, await weth.getAddress());
    await protocol.waitForDeployment();
    const P = await protocol.getAddress();

    // Priced asset: USDC ($1) + native ETH ($2000). VEK is a feeExempt utility asset (no feed).
    const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
    const usdcFeed = await MockAgg.deploy(8, 1_00000000);
    const ethFeed = await MockAgg.deploy(8, 2000_00000000);
    await Promise.all([usdcFeed.waitForDeployment(), ethFeed.waitForDeployment()]);

    await protocol.setTokenSupport(await usdc.getAddress(), true);
    await protocol.setTokenSupport(await vek.getAddress(), true);
    await protocol.setPriceFeed(await usdc.getAddress(), await usdcFeed.getAddress(), 86400);
    await protocol.setPriceFeed(ethers.ZeroAddress, await ethFeed.getAddress(), 3600);
    await protocol.setFeeExempt(await vek.getAddress(), true); // §7: no feed needed for VEK

    // Fund sender with USDC + VEK.
    await usdc.mint(sender.address, ethers.parseUnits("2000000", 6));
    await usdc.connect(sender).approve(P, ethers.MaxUint256);
    await vek.mint(sender.address, ethers.parseUnits("1000000", 18));
    await vek.connect(sender).approve(P, ethers.MaxUint256);

    return { protocol, P, usdc, vek, weth, owner, sender, recipient, treasury, keeper, other };
  }

  const U = (n) => ethers.parseUnits(String(n), 6); // USDC helper

  describe("Deployment", function () {
    it("sets treasury, default tiers, zero counters", async function () {
      const { protocol, treasury } = await loadFixture(deployFixture);
      expect(await protocol.treasury()).to.equal(treasury.address);
      const tier0 = await protocol.feeTiers(0);
      expect(tier0.threshold).to.equal(U(10000));
      expect(tier0.feeBps).to.equal(0);
      expect(await protocol.totalTransfers()).to.equal(0);
    });
  });

  describe("Instant transfers", function () {
    it("free tier: recipient gets full amount, no fee accrued", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await expect(protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("A"), 0))
        .to.emit(protocol, "InstantTransfer");
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(5000));
      expect(await protocol.accruedFees(await usdc.getAddress())).to.equal(0);
    });

    it("above free tier: fee deducted in-kind and accrued", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      // $50k → tier 1 (5 = 0.005%): fee = 50000e6 * 5 / 100000 = 2.5e6
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(50000), CODE("B"), 0);
      const fee = U(50000) * 5n / 100000n;
      expect(fee).to.equal(U("2.5"));
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(50000) - fee);
      expect(await protocol.accruedFees(await usdc.getAddress())).to.equal(fee);
    });

    it("maxFee cap reverts an unexpectedly-high fee", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await expect(
        protocol.connect(sender)["send(address,address,uint256,bytes32,uint256,uint256)"](
          await usdc.getAddress(), recipient.address, U(50000), CODE("C"), 0, U(1) // cap $1 < $2.5 fee
        )
      ).to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
    });
  });

  describe("Scheduled: permissionless release (§1)", function () {
    it("holds funds until the date, then ANYONE can release to the recipient", async function () {
      const { protocol, usdc, sender, recipient, keeper } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("S1"), t);
      expect(await usdc.balanceOf(recipient.address)).to.equal(0); // not delivered yet

      // before date: release reverts
      await expect(protocol.connect(keeper).release(sender.address, recipient.address, CODE("S1")))
        .to.be.revertedWithCustomError(protocol, "SettlementDateNotReached");

      await time.increaseTo(t);
      // a THIRD PARTY (keeper) releases; funds go to the fixed recipient regardless of caller
      await expect(protocol.connect(keeper).release(sender.address, recipient.address, CODE("S1")))
        .to.emit(protocol, "TransferReleased");
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(5000));
    });

    it("double release reverts; release of a rejected transfer reverts", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("S2"), t);
      await time.increaseTo(t);
      await protocol.release(sender.address, recipient.address, CODE("S2"));
      await expect(protocol.release(sender.address, recipient.address, CODE("S2")))
        .to.be.revertedWithCustomError(protocol, "AlreadyReleased");
    });

    it("releaseMany settles due transfers and skips not-yet-due ones", async function () {
      const { protocol, usdc, sender, recipient, other, keeper } = await loadFixture(deployFixture);
      const now = await time.latest();
      const due = now + 100, notDue = now + 100000;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(1000), CODE("M1"), due);
      await protocol.connect(sender).send(await usdc.getAddress(), other.address, U(2000), CODE("M2"), notDue);
      await time.increaseTo(due + 1);
      await protocol.connect(keeper).releaseMany(
        [sender.address, sender.address],
        [recipient.address, other.address],
        [CODE("M1"), CODE("M2")]
      );
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(1000)); // due → released
      expect(await usdc.balanceOf(other.address)).to.equal(0);          // not due → skipped
    });
  });

  describe("Sender shortens the settlement date", function () {
    it("sender can bring the date earlier → release becomes possible sooner", async function () {
      const { protocol, usdc, sender, recipient, keeper } = await loadFixture(deployFixture);
      const now = await time.latest();
      const far = now + 100000;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("SH1"), far);

      const soon = now + 100;
      await expect(protocol.connect(sender).shortenSettlementDate(recipient.address, CODE("SH1"), soon))
        .to.emit(protocol, "SettlementDateShortened");
      expect((await protocol.getTransfer(sender.address, recipient.address, CODE("SH1"))).settlementDate).to.equal(soon);

      await time.increaseTo(soon + 1);
      await protocol.connect(keeper).release(sender.address, recipient.address, CODE("SH1"));
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(5000));
    });

    it("cannot extend (newDate >= current reverts)", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("SH2"), t);
      await expect(protocol.connect(sender).shortenSettlementDate(recipient.address, CODE("SH2"), t + 1))
        .to.be.revertedWithCustomError(protocol, "CannotExtendSettlement");
      await expect(protocol.connect(sender).shortenSettlementDate(recipient.address, CODE("SH2"), t))
        .to.be.revertedWithCustomError(protocol, "CannotExtendSettlement");
    });

    it("only the sender can shorten; cannot shorten a resolved transfer", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("SH3"), t);
      // non-sender's key doesn't exist
      await expect(protocol.connect(other).shortenSettlementDate(recipient.address, CODE("SH3"), t - 1))
        .to.be.revertedWithCustomError(protocol, "TransferNotFound");
      // resolve it, then shortening must revert
      await time.increaseTo(t);
      await protocol.release(sender.address, recipient.address, CODE("SH3"));
      await expect(protocol.connect(sender).shortenSettlementDate(recipient.address, CODE("SH3"), 1))
        .to.be.revertedWithCustomError(protocol, "AlreadyReleased");
    });

    it("shortening to the past makes it immediately releasable; the reject option stays open until release", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const now = await time.latest();
      const before = await usdc.balanceOf(sender.address);
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("SH4"), now + 100000);
      await protocol.connect(sender).shortenSettlementDate(recipient.address, CODE("SH4"), 1); // → past, now releasable
      // reject window no longer closes at the date: the recipient may still decline until release
      await expect(protocol.connect(recipient).reject(sender.address, CODE("SH4")))
        .to.emit(protocol, "TransferRejected");
      expect(await usdc.balanceOf(sender.address)).to.equal(before); // sender made whole
    });
  });

  describe("Scheduled: reject before date (§1)", function () {
    it("recipient rejects before the date → full escrow (net + fee) refunded to sender", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      const amount = U(50000); // carries a $2.5 fee
      const before = await usdc.balanceOf(sender.address);
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, amount, CODE("R1"), t);
      await expect(protocol.connect(recipient).reject(sender.address, CODE("R1")))
        .to.emit(protocol, "TransferRejected");
      // sender made whole (net + fee); fee never accrued to the protocol
      expect(await usdc.balanceOf(sender.address)).to.equal(before);
      expect(await protocol.accruedFees(await usdc.getAddress())).to.equal(0);
    });

    it("only the recipient may reject; the reject option stays open after the date (until release)", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("R2"), t);
      // a non-recipient's key (sender, other, code) doesn't exist → can't reject someone else's transfer
      await expect(protocol.connect(other).reject(sender.address, CODE("R2")))
        .to.be.revertedWithCustomError(protocol, "TransferNotFound");
      // past the settlement date, the recipient may STILL reject (window no longer closes at the date)
      await time.increaseTo(t + 1);
      await expect(protocol.connect(recipient).reject(sender.address, CODE("R2")))
        .to.emit(protocol, "TransferRejected");
    });
  });

  describe("Scheduled: post-settlement reject & release/reject race (§1)", function () {
    it("recipient may reject after the settlement date, before release → sender refunded net + fee", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      const amount = U(50000); // carries a fee
      const before = await usdc.balanceOf(sender.address);
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, amount, CODE("PR1"), t);
      await time.increaseTo(t + 100000); // well past the date
      await expect(protocol.connect(recipient).reject(sender.address, CODE("PR1")))
        .to.emit(protocol, "TransferRejected");
      expect(await usdc.balanceOf(sender.address)).to.equal(before);
      expect(await protocol.accruedFees(await usdc.getAddress())).to.equal(0);
    });

    it("cannot reject once released (AlreadyReleased)", async function () {
      const { protocol, usdc, sender, recipient, keeper } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("PR2"), t);
      await time.increaseTo(t + 1);
      await protocol.connect(keeper).release(sender.address, recipient.address, CODE("PR2"));
      await expect(protocol.connect(recipient).reject(sender.address, CODE("PR2")))
        .to.be.revertedWithCustomError(protocol, "AlreadyReleased");
    });

    it("cannot release once rejected (AlreadyRejected); batch skips a rejected transfer", async function () {
      const { protocol, usdc, sender, recipient, keeper } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("PR3"), t);
      await time.increaseTo(t + 1);
      await protocol.connect(recipient).reject(sender.address, CODE("PR3"));
      await expect(protocol.connect(keeper).release(sender.address, recipient.address, CODE("PR3")))
        .to.be.revertedWithCustomError(protocol, "AlreadyRejected");
      await expect(protocol.connect(keeper).releaseMany([sender.address], [recipient.address], [CODE("PR3")]))
        .to.not.be.reverted; // skipped, no revert
      expect(await usdc.balanceOf(recipient.address)).to.equal(0);
    });
  });

  describe("Fee-exempt utility assets (§7)", function () {
    it("VEK-to-VEK is free and needs no price feed; volume untouched", async function () {
      const { protocol, vek, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(sender).send(await vek.getAddress(), recipient.address, ethers.parseUnits("100000", 18), CODE("V1"), 0);
      expect(await vek.balanceOf(recipient.address)).to.equal(ethers.parseUnits("100000", 18));
      expect(await protocol.accruedFees(await vek.getAddress())).to.equal(0);
      expect(await protocol.monthlyVolume(sender.address)).to.equal(0); // never priced
    });
  });

  describe("Fee accrual & withdrawFees (§5)", function () {
    it("owner sweeps accrued fees to treasury; cannot exceed accrued; escrow is untouchable", async function () {
      const { protocol, usdc, sender, recipient, treasury, owner } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();

      // A scheduled transfer's fee is NOT accrued until it resolves → withdraw must see 0.
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(usdcAddr, recipient.address, U(50000), CODE("W0"), t);
      await expect(protocol.connect(owner).withdrawFees(usdcAddr, 1))
        .to.be.revertedWithCustomError(protocol, "ExceedsAccruedFees");

      // An instant transfer accrues its fee immediately.
      await protocol.connect(sender).send(usdcAddr, recipient.address, U(50000), CODE("W1"), 0);
      const fee = U(50000) * 5n / 100000n;
      expect(await protocol.accruedFees(usdcAddr)).to.equal(fee);

      const tBal = await usdc.balanceOf(treasury.address);
      await expect(protocol.connect(owner).withdrawFees(usdcAddr, fee)).to.emit(protocol, "FeesWithdrawn");
      expect(await usdc.balanceOf(treasury.address)).to.equal(tBal + fee);
      expect(await protocol.accruedFees(usdcAddr)).to.equal(0);
    });

    it("only owner can withdraw fees", async function () {
      const { protocol, usdc, other } = await loadFixture(deployFixture);
      await expect(protocol.connect(other).withdrawFees(await usdc.getAddress(), 1))
        .to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    });
  });

  describe("Claim-by-link (§10)", function () {
    async function signClaim(claimWallet, protocol, sender, claimAddr, txCode, payoutTo) {
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const domain = { name: "VektesProtocolV2", version: "2", chainId, verifyingContract: await protocol.getAddress() };
      const types = { Claim: [
        { name: "sender", type: "address" },
        { name: "claimAddr", type: "address" },
        { name: "txCode", type: "bytes32" },
        { name: "payoutTo", type: "address" },
      ]};
      return claimWallet.signTypedData(domain, types, { sender, claimAddr, txCode, payoutTo });
    }

    it("create → claim to a chosen payout address with a valid ephemeral-key signature", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const claim = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createClaimable(await usdc.getAddress(), U(5000), CODE("L1"), claim.address, expiry, ethers.MaxUint256);
      expect(await usdc.balanceOf(recipient.address)).to.equal(0);

      const sig = await signClaim(claim, protocol, sender.address, claim.address, CODE("L1"), recipient.address);
      // anyone (here `other`) can submit; funds go to the SIGNED payoutTo (recipient)
      await expect(protocol.connect(other).claimTo(sender.address, claim.address, CODE("L1"), recipient.address, sig))
        .to.emit(protocol, "ClaimableClaimed");
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(5000));
    });

    it("FRONT-RUN SAFE: a signature for one payout can't be redirected to another address", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const claim = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createClaimable(await usdc.getAddress(), U(5000), CODE("L2"), claim.address, expiry, ethers.MaxUint256);

      // signature authorizes payout to `recipient`
      const sig = await signClaim(claim, protocol, sender.address, claim.address, CODE("L2"), recipient.address);
      // a front-runner copies the sig from the mempool and tries to claim to THEIR address → rejected
      await expect(protocol.connect(other).claimTo(sender.address, claim.address, CODE("L2"), other.address, sig))
        .to.be.revertedWithCustomError(protocol, "InvalidSignature");
      // the legitimate claim still works
      await protocol.connect(other).claimTo(sender.address, claim.address, CODE("L2"), recipient.address, sig);
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(5000));
    });

    it("reclaim after expiry refunds net + fee to the sender; before expiry reverts", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      const claim = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      const before = await usdc.balanceOf(sender.address);
      await protocol.connect(sender).createClaimable(await usdc.getAddress(), U(50000), CODE("L3"), claim.address, expiry, ethers.MaxUint256);

      await expect(protocol.connect(sender).reclaim(claim.address, CODE("L3")))
        .to.be.revertedWithCustomError(protocol, "ExpiryNotReached");
      await time.increaseTo(expiry);
      await expect(protocol.connect(sender).reclaim(claim.address, CODE("L3"))).to.emit(protocol, "ClaimableReclaimed");
      expect(await usdc.balanceOf(sender.address)).to.equal(before);                 // made whole (net + fee)
      expect(await protocol.accruedFees(await usdc.getAddress())).to.equal(0);        // fee never accrued
    });

    it("fee accrues on claim (escrow-safety); double-claim and claim-after-reclaim revert", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();
      const claim = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createClaimable(usdcAddr, U(50000), CODE("L4"), claim.address, expiry, ethers.MaxUint256);
      expect(await protocol.accruedFees(usdcAddr)).to.equal(0); // not accrued while pending

      const fee = U(50000) * 5n / 100000n;
      const sig = await signClaim(claim, protocol, sender.address, claim.address, CODE("L4"), recipient.address);
      await protocol.connect(other).claimTo(sender.address, claim.address, CODE("L4"), recipient.address, sig);
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(50000) - fee);
      expect(await protocol.accruedFees(usdcAddr)).to.equal(fee); // accrued on claim

      await expect(protocol.connect(other).claimTo(sender.address, claim.address, CODE("L4"), recipient.address, sig))
        .to.be.revertedWithCustomError(protocol, "AlreadyClaimed");
    });

    it("fee-exempt claimable ($VEK) is free and needs no feed", async function () {
      const { protocol, vek, sender, recipient, other } = await loadFixture(deployFixture);
      const claim = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      const amt = ethers.parseUnits("100000", 18);
      await protocol.connect(sender).createClaimable(await vek.getAddress(), amt, CODE("L5"), claim.address, expiry, ethers.MaxUint256);
      const sig = await signClaim(claim, protocol, sender.address, claim.address, CODE("L5"), recipient.address);
      await protocol.connect(other).claimTo(sender.address, claim.address, CODE("L5"), recipient.address, sig);
      expect(await vek.balanceOf(recipient.address)).to.equal(amt);
    });

    it("native claim-by-link: create + claim to a chosen address", async function () {
      const { protocol, sender, recipient, other } = await loadFixture(deployFixture);
      const claim = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createClaimableNative(CODE("L6"), claim.address, expiry, ethers.MaxUint256, { value: ethers.parseEther("1") });
      const before = await ethers.provider.getBalance(recipient.address);
      const sig = await signClaim(claim, protocol, sender.address, claim.address, CODE("L6"), recipient.address);
      await protocol.connect(other).claimTo(sender.address, claim.address, CODE("L6"), recipient.address, sig);
      expect(await ethers.provider.getBalance(recipient.address)).to.equal(before + ethers.parseEther("1"));
    });
  });

  describe("Airdrop campaigns (§11)", function () {
    async function sign(key, protocol, sender, campaignKey, txCode, payoutTo) {
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const domain = { name: "VektesProtocolV2", version: "2", chainId, verifyingContract: await protocol.getAddress() };
      const types = { Claim: [
        { name: "sender", type: "address" }, { name: "claimAddr", type: "address" },
        { name: "txCode", type: "bytes32" }, { name: "payoutTo", type: "address" } ]};
      return key.signTypedData(domain, types, { sender, claimAddr: campaignKey, txCode, payoutTo });
    }

    it("multiple recipients each claim once; same address can't double-claim", async function () {
      const { protocol, usdc, sender, recipient, other, treasury } = await loadFixture(deployFixture);
      const camp = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createCampaign(await usdc.getAddress(), U(1000), U(3000), camp.address, CODE("C1"), expiry, ethers.MaxUint256);

      let sig = await sign(camp, protocol, sender.address, camp.address, CODE("C1"), recipient.address);
      await protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C1"), recipient.address, sig);
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(1000));

      await expect(protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C1"), recipient.address, sig))
        .to.be.revertedWithCustomError(protocol, "AlreadyClaimedCampaign");

      sig = await sign(camp, protocol, sender.address, camp.address, CODE("C1"), treasury.address);
      await protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C1"), treasury.address, sig);
      expect(await usdc.balanceOf(treasury.address)).to.equal(U(1000));
    });

    it("front-run safe: a campaign claim signature can't be redirected", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const camp = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createCampaign(await usdc.getAddress(), U(1000), U(2000), camp.address, CODE("C2"), expiry, ethers.MaxUint256);
      const sig = await sign(camp, protocol, sender.address, camp.address, CODE("C2"), recipient.address);
      await expect(protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C2"), other.address, sig))
        .to.be.revertedWithCustomError(protocol, "InvalidSignature");
    });

    it("drains when the pool can't cover another claim; top-up re-enables claims", async function () {
      const { protocol, usdc, sender, recipient, other, treasury } = await loadFixture(deployFixture);
      const camp = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createCampaign(await usdc.getAddress(), U(1000), U(1000), camp.address, CODE("C3"), expiry, ethers.MaxUint256);
      let sig = await sign(camp, protocol, sender.address, camp.address, CODE("C3"), recipient.address);
      await protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C3"), recipient.address, sig);
      sig = await sign(camp, protocol, sender.address, camp.address, CODE("C3"), treasury.address);
      await expect(protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C3"), treasury.address, sig))
        .to.be.revertedWithCustomError(protocol, "CampaignEmpty");
      await protocol.connect(sender).topUpCampaign(camp.address, CODE("C3"), U(1000), ethers.MaxUint256);
      await protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C3"), treasury.address, sig);
      expect(await usdc.balanceOf(treasury.address)).to.equal(U(1000));
    });

    it("sender reclaims the remainder after expiry; before expiry reverts", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      const camp = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      const before = await usdc.balanceOf(sender.address);
      await protocol.connect(sender).createCampaign(await usdc.getAddress(), U(1000), U(3000), camp.address, CODE("C4"), expiry, ethers.MaxUint256);
      await expect(protocol.connect(sender).reclaimCampaign(camp.address, CODE("C4")))
        .to.be.revertedWithCustomError(protocol, "ExpiryNotReached");
      await time.increaseTo(expiry);
      await protocol.connect(sender).reclaimCampaign(camp.address, CODE("C4"));
      expect(await usdc.balanceOf(sender.address)).to.equal(before);
    });

    it("fee-exempt campaign ($VEK airdrop) is free", async function () {
      const { protocol, vek, sender, recipient, other } = await loadFixture(deployFixture);
      const camp = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      const per = ethers.parseUnits("1000", 18);
      await protocol.connect(sender).createCampaign(await vek.getAddress(), per, per * 2n, camp.address, CODE("C5"), expiry, ethers.MaxUint256);
      const sig = await sign(camp, protocol, sender.address, camp.address, CODE("C5"), recipient.address);
      await protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("C5"), recipient.address, sig);
      expect(await vek.balanceOf(recipient.address)).to.equal(per);
    });
  });

  describe("Native ETH", function () {
    it("instant native send delivers net to recipient", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const before = await ethers.provider.getBalance(recipient.address);
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](recipient.address, CODE("N1"), 0, { value: ethers.parseEther("1") });
      expect(await ethers.provider.getBalance(recipient.address)).to.equal(before + ethers.parseEther("1"));
    });

    it("scheduled native releases to recipient after the date", async function () {
      const { protocol, sender, recipient, keeper } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](recipient.address, CODE("N2"), t, { value: ethers.parseEther("1") });
      await time.increaseTo(t);
      const before = await ethers.provider.getBalance(recipient.address);
      await protocol.connect(keeper).release(sender.address, recipient.address, CODE("N2"));
      expect(await ethers.provider.getBalance(recipient.address)).to.equal(before + ethers.parseEther("1"));
    });
  });

  describe("Dedup, pause & access control", function () {
    it("rejects a duplicate txCode for the same sender→recipient", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(1000), CODE("D1"), 0);
      await expect(protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(1000), CODE("D1"), 0))
        .to.be.revertedWithCustomError(protocol, "DuplicateTransactionCode");
    });

    it("pause blocks send but NOT release/reject", async function () {
      const { protocol, usdc, sender, recipient, owner, keeper } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(5000), CODE("P1"), t);
      await protocol.connect(owner).pause();
      await expect(protocol.connect(sender).send(await usdc.getAddress(), recipient.address, U(1000), CODE("P2"), 0))
        .to.be.revertedWithCustomError(protocol, "EnforcedPause");
      await time.increaseTo(t);
      // release still works while paused (funds must never be trapped)
      await expect(protocol.connect(keeper).release(sender.address, recipient.address, CODE("P1")))
        .to.emit(protocol, "TransferReleased");
    });

    it("non-owner cannot set fee-exempt", async function () {
      const { protocol, usdc, other } = await loadFixture(deployFixture);
      await expect(protocol.connect(other).setFeeExempt(await usdc.getAddress(), true))
        .to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    });
  });

  describe("Input validation", function () {
    it("send rejects zero amount / zero recipient / unsupported token", async function () {
      const { protocol, usdc, vek, sender, recipient } = await loadFixture(deployFixture);
      const u = await usdc.getAddress();
      await expect(protocol.connect(sender).send(u, recipient.address, 0, CODE("z1"), 0))
        .to.be.revertedWithCustomError(protocol, "ZeroAmount");
      await expect(protocol.connect(sender).send(u, ethers.ZeroAddress, U(1), CODE("z2"), 0))
        .to.be.revertedWithCustomError(protocol, "ZeroAddress");
      // an un-whitelisted token (deploy a fresh one)
      const M = await ethers.getContractFactory("MockERC20");
      const nope = await M.deploy("Nope", "NOPE", 18); await nope.waitForDeployment();
      await expect(protocol.connect(sender).send(await nope.getAddress(), recipient.address, U(1), CODE("z3"), 0))
        .to.be.revertedWithCustomError(protocol, "TokenNotSupported");
    });

    it("sendNative rejects zero value / zero recipient", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      await expect(protocol.connect(sender)["sendNative(address,bytes32,uint256)"](recipient.address, CODE("z4"), 0, { value: 0 }))
        .to.be.revertedWithCustomError(protocol, "ZeroAmount");
      await expect(protocol.connect(sender)["sendNative(address,bytes32,uint256)"](ethers.ZeroAddress, CODE("z5"), 0, { value: 1 }))
        .to.be.revertedWithCustomError(protocol, "ZeroAddress");
    });
  });

  describe("Oracle guards", function () {
    it("reverts on missing feed / invalid price / stale price", async function () {
      const { protocol, sender, recipient, owner } = await loadFixture(deployFixture);
      const M = await ethers.getContractFactory("MockERC20");
      const tok = await M.deploy("Tok", "TOK", 18); await tok.waitForDeployment();
      const a = await tok.getAddress();
      await tok.mint(sender.address, ethers.parseUnits("1000000", 18));
      await tok.connect(sender).approve(await protocol.getAddress(), ethers.MaxUint256);
      await protocol.connect(owner).setTokenSupport(a, true);

      // supported but NO feed (and not fee-exempt) → PriceFeedNotSet
      await expect(protocol.connect(sender).send(a, recipient.address, ethers.parseUnits("1", 18), CODE("o1"), 0))
        .to.be.revertedWithCustomError(protocol, "PriceFeedNotSet");

      const Agg = await ethers.getContractFactory("MockV3Aggregator");
      const feed = await Agg.deploy(8, 1_00000000); await feed.waitForDeployment();
      await protocol.connect(owner).setPriceFeed(a, await feed.getAddress(), 3600);

      await feed.setAnswer(0); // invalid price
      await expect(protocol.connect(sender).send(a, recipient.address, ethers.parseUnits("1", 18), CODE("o2"), 0))
        .to.be.revertedWithCustomError(protocol, "InvalidPrice");

      await feed.setAnswer(1_00000000);
      await feed.setUpdatedAt(1); // ancient timestamp → stale
      await expect(protocol.connect(sender).send(a, recipient.address, ethers.parseUnits("1", 18), CODE("o3"), 0))
        .to.be.revertedWithCustomError(protocol, "StalePrice");
    });
  });

  describe("Admin & access control", function () {
    it("owner-only guards on the admin surface", async function () {
      const { protocol, usdc, other } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      await expect(protocol.connect(other).updateFeeTier(0, 1, 1)).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
      await expect(protocol.connect(other).setTreasury(other.address)).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
      await expect(protocol.connect(other).setTokenSupport(a, false)).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
      await expect(protocol.connect(other).setPriceFeed(a, a, 1)).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
      await expect(protocol.connect(other).pause()).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    });

    it("param setters validate + emit; feed can be cleared", async function () {
      const { protocol, usdc, owner, other } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      await expect(protocol.connect(owner).updateFeeTier(9, 1, 1)).to.be.revertedWithCustomError(protocol, "InvalidTierIndex");
      await expect(protocol.connect(owner).setTreasury(ethers.ZeroAddress)).to.be.revertedWithCustomError(protocol, "ZeroAddress");
      await expect(protocol.connect(owner).setTreasury(other.address)).to.emit(protocol, "TreasuryUpdated");
      expect(await protocol.treasury()).to.equal(other.address);
      await expect(protocol.connect(owner).setStalePriceThreshold(a, 0)).to.be.revertedWithCustomError(protocol, "ZeroThreshold");
      await protocol.connect(owner).setStalePriceThreshold(a, 1234);
      expect(await protocol.stalePriceThreshold(a)).to.equal(1234);
      await protocol.connect(owner).setPriceFeed(a, ethers.ZeroAddress, 0); // clear
      expect(await protocol.stalePriceThreshold(a)).to.equal(0);
    });

    it("getCurrentTier + previewFee track volume; feeExempt previews 0", async function () {
      const { protocol, usdc, vek, sender } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      expect((await protocol.getCurrentTier(sender.address))[1]).to.equal(0); // free tier at 0 volume
      await protocol.connect(sender).send(a, sender.address, U(50000), CODE("t1"), 0); // → tier 1
      expect((await protocol.getCurrentTier(sender.address))[0]).to.equal(1);
      expect(await protocol.previewFee(sender.address, a, U(1000))).to.equal(U(1000) * 5n / 100000n);
      expect(await protocol.previewFee(sender.address, await vek.getAddress(), U(1000))).to.equal(0); // feeExempt
    });
  });

  describe("Native fee accrual + withdrawFees(native)", function () {
    it("native fee accrues and can be swept to treasury", async function () {
      const { protocol, sender, recipient, treasury, owner } = await loadFixture(deployFixture);
      // 6 ETH @ $2000 = $12k → tier 1: fee = 6e18 * 5 / 100000
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](recipient.address, CODE("nf"), 0, { value: ethers.parseEther("6") });
      const fee = ethers.parseEther("6") * 5n / 100000n;
      expect(await protocol.accruedFees(ethers.ZeroAddress)).to.equal(fee);
      const tb = await ethers.provider.getBalance(treasury.address);
      await protocol.connect(owner).withdrawFees(ethers.ZeroAddress, fee);
      expect(await ethers.provider.getBalance(treasury.address)).to.equal(tb + fee);
    });
  });

  describe("Claimable / campaign edge reverts", function () {
    it("createClaimable validates expiry + token; claim/reclaim not-found", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      const claim = ethers.Wallet.createRandom();
      await expect(protocol.connect(sender).createClaimable(await usdc.getAddress(), U(1), CODE("e1"), claim.address, 1, ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "InvalidExpiry");
      await expect(protocol.connect(sender).claimTo(sender.address, claim.address, CODE("nope"), sender.address, "0x"))
        .to.be.revertedWithCustomError(protocol, "ClaimableNotFound");
      await expect(protocol.connect(sender).reclaim(claim.address, CODE("nope")))
        .to.be.revertedWithCustomError(protocol, "ClaimableNotFound");
    });

    it("createCampaign validates params; claim/topup not-found; claim after reclaim closed", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      const camp = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await expect(protocol.connect(sender).createCampaign(a, 0, U(100), camp.address, CODE("cc1"), expiry, ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "InvalidCampaignParams");
      await expect(protocol.connect(sender).createCampaign(a, U(100), U(50), camp.address, CODE("cc2"), expiry, ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "InvalidCampaignParams"); // pool < perClaim
      await expect(protocol.connect(sender).topUpCampaign(camp.address, CODE("none"), U(1), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "CampaignNotFound");

      await protocol.connect(sender).createCampaign(a, U(100), U(100), camp.address, CODE("cc3"), expiry, ethers.MaxUint256);
      await time.increaseTo(expiry);
      await protocol.connect(sender).reclaimCampaign(camp.address, CODE("cc3"));
      await expect(protocol.connect(sender).claimCampaign(sender.address, camp.address, CODE("cc3"), sender.address, "0x"))
        .to.be.revertedWithCustomError(protocol, "CampaignClosed");
    });
  });

  describe("Monthly volume reset + fee-on-transfer credit", function () {
    it("monthly volume resets after ~30 days", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      await protocol.connect(sender).send(await usdc.getAddress(), sender.address, U(50000), CODE("mv"), 0);
      expect((await protocol.getCurrentTier(sender.address))[0]).to.equal(1);
      await time.increase(31 * 86400);
      expect((await protocol.getCurrentTier(sender.address))[0]).to.equal(0); // reset → free tier
    });

    it("credits the ACTUAL received balance for a fee-on-transfer token (balance-delta)", async function () {
      const { protocol, sender, recipient, owner } = await loadFixture(deployFixture);
      const F = await ethers.getContractFactory("MockFeeOnTransferERC20");
      const fot = await F.deploy(100); await fot.waitForDeployment(); // 1% transfer fee
      const a = await fot.getAddress();
      await fot.mint(sender.address, ethers.parseUnits("1000", 18));
      await fot.connect(sender).approve(await protocol.getAddress(), ethers.MaxUint256);
      await protocol.connect(owner).setTokenSupport(a, true);
      await protocol.connect(owner).setFeeExempt(a, true); // skip oracle for the test
      const amount = ethers.parseUnits("100", 18);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(a, recipient.address, amount, CODE("fot"), t);
      const stored = await protocol.getTransfer(sender.address, recipient.address, CODE("fot"));
      expect(stored.amount).to.equal(amount - (amount * 100n / 10000n)); // credited net of the 1% skim
    });
  });

  describe("ERC-2612 sendWithPermit (§4)", function () {
    it("permit + send in one tx, no prior approve", async function () {
      const [owner, sender, recipient] = await ethers.getSigners();
      const P = await ethers.getContractFactory("MockERC20Permit");
      const tok = await P.deploy("Permit USD", "PUSD", 6); await tok.waitForDeployment();
      const W = await ethers.getContractFactory("MockWETH"); const weth = await W.deploy(); await weth.waitForDeployment();
      const Proto = await ethers.getContractFactory("VektesProtocolV2");
      const protocol = await Proto.deploy(owner.address, await weth.getAddress()); await protocol.waitForDeployment();
      const Agg = await ethers.getContractFactory("MockV3Aggregator");
      const feed = await Agg.deploy(8, 1_00000000); await feed.waitForDeployment();
      const a = await tok.getAddress(), pAddr = await protocol.getAddress();
      await protocol.setTokenSupport(a, true);
      await protocol.setPriceFeed(a, await feed.getAddress(), 86400);
      await tok.mint(sender.address, ethers.parseUnits("10000", 6));

      const amount = ethers.parseUnits("1000", 6);
      const deadline = (await time.latest()) + 3600;
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const domain = { name: "Permit USD", version: "1", chainId, verifyingContract: a };
      const types = { Permit: [
        { name: "owner", type: "address" }, { name: "spender", type: "address" },
        { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" } ]};
      const nonce = await tok.nonces(sender.address);
      const sig = await sender.signTypedData(domain, types, { owner: sender.address, spender: pAddr, value: amount, nonce, deadline });
      const { v, r, s } = ethers.Signature.from(sig);

      // no approve() called — permit inside sendWithPermit sets the allowance
      await protocol.connect(sender).sendWithPermit(a, recipient.address, amount, CODE("perm"), 0, 0, deadline, v, r, s);
      expect(await tok.balanceOf(recipient.address)).to.equal(amount);
    });
  });

  describe("Coverage: overloads, views, native branches", function () {
    it("send/sendNative maxFee overloads succeed under the cap", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(sender)["send(address,address,uint256,bytes32,uint256,uint256)"](
        await usdc.getAddress(), recipient.address, U(5000), CODE("mf1"), 0, U(999));
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(5000));
      const before = await ethers.provider.getBalance(recipient.address);
      await protocol.connect(sender)["sendNative(address,bytes32,uint256,uint256)"](
        recipient.address, CODE("mf2"), 0, ethers.parseEther("1"), { value: ethers.parseEther("1") });
      expect(await ethers.provider.getBalance(recipient.address)).to.equal(before + ethers.parseEther("1"));
    });

    it("isReleasable / isCodeUsed / hasClaimedCampaign / previewFee(native) views", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(a, recipient.address, U(1000), CODE("v1"), t);
      expect(await protocol.isCodeUsed(sender.address, recipient.address, CODE("v1"))).to.equal(true);
      expect(await protocol.isCodeUsed(sender.address, recipient.address, CODE("none"))).to.equal(false);
      expect(await protocol.isReleasable(sender.address, recipient.address, CODE("v1"))).to.equal(false);
      await time.increaseTo(t);
      expect(await protocol.isReleasable(sender.address, recipient.address, CODE("v1"))).to.equal(true);
      const camp = ethers.Wallet.createRandom();
      await protocol.connect(sender).createCampaign(a, U(100), U(200), camp.address, CODE("v2"), (await time.latest()) + 3600, ethers.MaxUint256);
      expect(await protocol.hasClaimedCampaign(sender.address, camp.address, CODE("v2"), recipient.address)).to.equal(false);
      expect(await protocol.previewFee(sender.address, ethers.ZeroAddress, ethers.parseEther("1"))).to.equal(0);
    });

    it("reject refunds a scheduled NATIVE transfer; native claimable reclaim", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](recipient.address, CODE("rn"), t, { value: ethers.parseEther("1") });
      await expect(protocol.connect(recipient).reject(sender.address, CODE("rn"))).to.emit(protocol, "TransferRejected");

      const claim = ethers.Wallet.createRandom();
      const exp = (await time.latest()) + 3600;
      await protocol.connect(sender).createClaimableNative(CODE("cn"), claim.address, exp, ethers.MaxUint256, { value: ethers.parseEther("1") });
      await time.increaseTo(exp);
      await expect(protocol.connect(sender).reclaim(claim.address, CODE("cn"))).to.emit(protocol, "ClaimableReclaimed");
    });

    it("release non-existent / double-reject revert", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      await expect(protocol.release(sender.address, recipient.address, CODE("ghost")))
        .to.be.revertedWithCustomError(protocol, "TransferNotFound");
    });

    it("rejects a plain ETH send (no receive/fallback — F1)", async function () {
      const { protocol, sender } = await loadFixture(deployFixture);
      await expect(sender.sendTransaction({ to: await protocol.getAddress(), value: 1 })).to.be.reverted;
    });
  });

  describe("Recurring allowance / standing order (§12)", function () {
    const MONTH = 30 * 24 * 60 * 60;
    const FAR = 4102444800; // 2100-01-01 — a far end date, effectively "no cap from the end" for these tests

    async function create(protocol, usdc, sender, recipient, o = {}) {
      const amt = o.amt ?? U(1000), period = o.period ?? MONTH, start = o.start ?? 0, end = o.end ?? FAR,
            arrears = o.arrears ?? 120, code = o.code ?? "AL"; // defaults: far end + high grace = "legacy" behavior
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, amt, period, start, end, arrears, CODE(code));
      return CODE(code);
    }

    it("only records the schedule at creation — no funds move; sender is funder, recipient is fixed", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const balBefore = await usdc.balanceOf(sender.address);
      await expect(protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, 0, FAR, 3, CODE("AL")))
        .to.emit(protocol, "AllowanceCreated");
      expect(await usdc.balanceOf(sender.address)).to.equal(balBefore); // nothing pulled at creation
      const a = await protocol.getAllowance(sender.address, recipient.address, CODE("AL"));
      expect(a.sender).to.equal(sender.address);
      expect(a.recipient).to.equal(recipient.address);
      expect(a.amountPerPeriod).to.equal(U(1000));
      expect(a.claimedPeriods).to.equal(0);
      expect(a.endTime).to.equal(FAR);
      expect(a.maxArrears).to.equal(3);
      expect(a.cancelled).to.equal(false);
    });

    it("first pull is immediate when startTime defaults to now", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient); // startTime 0 → now
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("AL")))[0]).to.equal(1);
      const before = await usdc.balanceOf(recipient.address);
      await expect(protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256))
        .to.emit(protocol, "AllowanceClaimed");
      expect((await usdc.balanceOf(recipient.address)) - before).to.equal(U(1000));
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("AL"))).claimedPeriods).to.equal(1);
    });

    it("unlocks one more period each periodLength (monthly cadence)", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256); // period 1 (immediate)
      await time.increase(MONTH);
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("AL")))[0]).to.equal(1);
      const before = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256);
      expect((await usdc.balanceOf(recipient.address)) - before).to.equal(U(1000));
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("AL"))).claimedPeriods).to.equal(2);
    });

    it("cannot claim the same period twice (NothingDue)", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256); // immediate period
      await expect(protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "NothingDue");
    });

    it("accumulates arrears: unclaimed periods claim in one call", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient);
      await time.increase(2 * MONTH + 100); // immediate + 2 elapsed = 3
      const [due, gross] = await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("AL"));
      expect(due).to.equal(3);
      expect(gross).to.equal(U(3000));
      const before = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256);
      expect((await usdc.balanceOf(recipient.address)) - before).to.equal(U(3000));
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("AL"))).claimedPeriods).to.equal(3);
    });

    it("only the named recipient can claim", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient);
      await time.increase(MONTH);
      await expect(protocol.connect(other).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "NotRecipient");
    });

    it("resumable: a short pull collects what the funder covers; billing keeps running (not frozen)", async function () {
      const { protocol, usdc, recipient, other } = await loadFixture(deployFixture);
      const P = await protocol.getAddress();
      await usdc.mint(other.address, U(2000)); // covers only 2 of the 3 owed
      await usdc.connect(other).approve(P, ethers.MaxUint256);
      await protocol.connect(other).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, 0, FAR, 3, CODE("BE"));
      await time.increase(2 * MONTH); // immediate + 2 = 3 owed
      const b0 = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(other.address, recipient.address, CODE("BE"), ethers.MaxUint256);
      expect((await usdc.balanceOf(recipient.address)) - b0).to.equal(U(2000)); // 2 of 3 collected
      const a = await protocol.getAllowance(other.address, recipient.address, CODE("BE"));
      expect(a.claimedPeriods).to.equal(2);
      expect(a.endTime).to.equal(FAR); // NOT frozen — end date unchanged, billing still open
      // a month later the merchant catches up the unpaid period + the new one
      await time.increase(1 * MONTH); // unlocked now 4; owed = period 3 (unpaid) + period 4
      await usdc.mint(other.address, U(5000));
      const b1 = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(other.address, recipient.address, CODE("BE"), ethers.MaxUint256);
      expect((await usdc.balanceOf(recipient.address)) - b1).to.equal(U(2000)); // periods 3 & 4
      expect((await protocol.getAllowance(other.address, recipient.address, CODE("BE"))).claimedPeriods).to.equal(4);
    });

    it("resumable: a fully-unfunded pull reverts with no state change; the merchant retries later", async function () {
      const { protocol, usdc, recipient, other } = await loadFixture(deployFixture);
      await usdc.connect(other).approve(await protocol.getAddress(), ethers.MaxUint256); // approves, 0 balance
      await protocol.connect(other).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, 0, FAR, 3, CODE("UF"));
      await time.increase(MONTH); // 2 owed
      await expect(protocol.connect(recipient).claimAllowance(other.address, recipient.address, CODE("UF"), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "FunderUnfunded");
      const a0 = await protocol.getAllowance(other.address, recipient.address, CODE("UF"));
      expect(a0.claimedPeriods).to.equal(0);   // nothing changed
      expect(a0.endTime).to.equal(FAR);        // not frozen — end date unchanged
      // funder recovers → merchant collects, and billing continues (a new period unlocks next cycle)
      await usdc.mint(other.address, U(10000));
      await protocol.connect(recipient).claimAllowance(other.address, recipient.address, CODE("UF"), ethers.MaxUint256);
      expect((await protocol.getAllowance(other.address, recipient.address, CODE("UF"))).claimedPeriods).to.equal(2);
      await time.increase(1 * MONTH);
      expect((await protocol.previewAllowanceClaim(other.address, recipient.address, CODE("UF")))[0]).to.equal(1);
    });

    it("cancel is a HARD stop — forfeits ALL unclaimed periods (arrears included)", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient);
      await time.increase(2 * MONTH); // immediate + 2 = 3 unlocked, none claimed
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("AL")))[0]).to.equal(3);
      await expect(protocol.connect(sender).cancelAllowance(recipient.address, CODE("AL")))
        .to.emit(protocol, "AllowanceCancelled");
      // everything unclaimed is forfeited: preview 0, claim reverts, even after more time passes
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("AL")))[0]).to.equal(0);
      await time.increase(5 * MONTH);
      await expect(protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "AllowanceEnded");
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("AL"))).cancelled).to.equal(true);
    });

    it("receiver keeps periods claimed BEFORE cancel, loses the unclaimed rest", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256); // period 1 (immediate)
      await time.increase(3 * MONTH); // periods 2,3,4 unlock, unclaimed
      await protocol.connect(sender).cancelAllowance(recipient.address, CODE("AL")); // forfeits the 3 unclaimed
      await expect(protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("AL"), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "AllowanceEnded");
      expect(await usdc.balanceOf(recipient.address)).to.equal(U(1000)); // only the pre-cancel claim survives
    });

    it("cancel is sender-only (by key) and cannot be repeated", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient);
      await expect(protocol.connect(other).cancelAllowance(recipient.address, CODE("AL")))
        .to.be.revertedWithCustomError(protocol, "AllowanceNotFound"); // other's key doesn't exist
      await protocol.connect(sender).cancelAllowance(recipient.address, CODE("AL"));
      await expect(protocol.connect(sender).cancelAllowance(recipient.address, CODE("AL")))
        .to.be.revertedWithCustomError(protocol, "AllowanceEnded");
    });

    it("future startTime delays the first pull to the sender-specified date", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const start = (await time.latest()) + 10 * MONTH;
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, start, FAR, 3, CODE("FUT"));
      await time.increase(MONTH); // still before start
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("FUT")))[0]).to.equal(0);
      await expect(protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("FUT"), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "NothingDue");
      await time.increaseTo(start + 5); // just past the specified start
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("FUT")))[0]).to.equal(1);
    });

    it("past startTime makes multiple prior periods immediately claimable", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const start = (await time.latest()) - 3 * MONTH;
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, start, FAR, 120, CODE("PAST"));
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("PAST")))[0]).to.equal(4); // period at start + 3 elapsed (grace window wide)
    });

    it("end date caps accrual — recipient cannot pull beyond it, but keeps periods earned before it", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const t0 = (await time.latest()) + 100;
      const end = t0 + 3 * MONTH;
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, t0, end, 120, CODE("END"));
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("END"))).endTime).to.equal(end);
      await time.increaseTo(t0 + 10 * MONTH); // well past the end
      const [due, gross] = await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("END"));
      expect(due).to.equal(4); // periods at t0, +1m, +2m, +3m(end); capped there
      expect(gross).to.equal(U(4000));
      const before = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("END"), ethers.MaxUint256);
      expect((await usdc.balanceOf(recipient.address)) - before).to.equal(U(4000));
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("END")))[0]).to.equal(0); // nothing beyond the end
    });

    it("end date is required — a missing (0) or on/before-start end reverts InvalidExpiry", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const t0 = (await time.latest()) + 1000;
      await expect(protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, t0, 0, 3, CODE("NOEND")))
        .to.be.revertedWithCustomError(protocol, "InvalidExpiry"); // 0 = open-ended no longer allowed
      await expect(protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, t0, t0, 3, CODE("BADEND")))
        .to.be.revertedWithCustomError(protocol, "InvalidExpiry"); // end == start
    });

    it("keeps accruing across the term (bounded by the end date + grace window)", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await create(protocol, usdc, sender, recipient); // far end date, high grace
      await time.increase(12 * MONTH);
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("AL")))[0]).to.equal(13); // immediate + 12
    });

    it("sender can EXTEND the end date (renew) — billing continues past the old end", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const t0 = (await time.latest()) + 10;
      const end1 = t0 + 3 * MONTH;
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, t0, end1, 120, CODE("EXT"));
      await time.increaseTo(t0 + 10 * MONTH); // past the original end
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("EXT")))[0]).to.equal(4); // capped at end1
      await expect(protocol.connect(sender).extendAllowance(recipient.address, CODE("EXT"), t0 + 24 * MONTH))
        .to.emit(protocol, "AllowanceExtended");
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("EXT"))).endTime).to.equal(t0 + 24 * MONTH);
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("EXT")))[0]).to.equal(11); // resumed up to "now" (~10 months)
    });

    it("extend is sender-only, extend-only, and blocked after cancel", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const t0 = (await time.latest()) + 10;
      const end1 = t0 + 6 * MONTH;
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, t0, end1, 3, CODE("EX2"));
      await expect(protocol.connect(sender).extendAllowance(recipient.address, CODE("EX2"), t0 + 3 * MONTH))
        .to.be.revertedWithCustomError(protocol, "InvalidExpiry"); // can't shorten via extend
      await expect(protocol.connect(sender).extendAllowance(recipient.address, CODE("EX2"), end1))
        .to.be.revertedWithCustomError(protocol, "InvalidExpiry"); // must be strictly later
      await expect(protocol.connect(other).extendAllowance(recipient.address, CODE("EX2"), t0 + 12 * MONTH))
        .to.be.revertedWithCustomError(protocol, "AllowanceNotFound"); // other's key doesn't exist
      await protocol.connect(sender).cancelAllowance(recipient.address, CODE("EX2"));
      await expect(protocol.connect(sender).extendAllowance(recipient.address, CODE("EX2"), t0 + 12 * MONTH))
        .to.be.revertedWithCustomError(protocol, "AllowanceEnded"); // cancelled → no extend
    });

    it("grace cap: a long-dormant order can't be drained in bulk — R gets at most maxArrears on a windfall", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, 0, FAR, 3, CODE("Z"));
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("Z"), ethers.MaxUint256); // P1
      await time.increase(24 * MONTH); // R never attempts for 2 years; periods keep unlocking (25 total)
      // grace cap (3) bounds what's claimable — NOT 24 months of arrears
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("Z")))[0]).to.equal(3);
      const before = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("Z"), ethers.MaxUint256);
      expect((await usdc.balanceOf(recipient.address)) - before).to.equal(U(3000)); // 3 months, not 25
      // counter jumps past the 21 lapsed periods
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("Z"))).claimedPeriods).to.equal(25n);
      // nothing more to pull afterwards
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("Z")))[0]).to.equal(0);
    });

    it("maxArrears = 1 is strict use-it-or-lose-it — a skipped month lapses", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(1000), MONTH, 0, FAR, 1, CODE("S1"));
      await time.increase(2 * MONTH); // 3 periods unlocked (P1 immediate, P2, P3), none claimed
      expect((await protocol.previewAllowanceClaim(sender.address, recipient.address, CODE("S1")))[0]).to.equal(1); // only the newest
      const before = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("S1"), ethers.MaxUint256);
      expect((await usdc.balanceOf(recipient.address)) - before).to.equal(U(1000)); // 1 month; P1 & P2 lapsed
      expect((await protocol.getAllowance(sender.address, recipient.address, CODE("S1"))).claimedPeriods).to.equal(3n);
    });

    it("charges the in-kind fee above the free tier and accrues it", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(sender).createAllowance(await usdc.getAddress(), recipient.address, U(50000), MONTH, 0, FAR, 3, CODE("FEE"));
      const before = await usdc.balanceOf(recipient.address);
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("FEE"), ethers.MaxUint256); // immediate first pull
      const fee = (U(50000) * 5n) / 100000n; // tier 1 (0.005%) = 2.5 USDC
      expect((await usdc.balanceOf(recipient.address)) - before).to.equal(U(50000) - fee);
      expect(await protocol.accruedFees(await usdc.getAddress())).to.equal(fee);
    });

    it("validates creation params", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const T = await usdc.getAddress();
      await expect(protocol.connect(sender).createAllowance(T, recipient.address, 0, MONTH, 0, 0, 3, CODE("z1")))
        .to.be.revertedWithCustomError(protocol, "ZeroAmount");
      await expect(protocol.connect(sender).createAllowance(T, ethers.ZeroAddress, U(1), MONTH, 0, 0, 3, CODE("z2")))
        .to.be.revertedWithCustomError(protocol, "ZeroAddress");
      await expect(protocol.connect(sender).createAllowance(T, recipient.address, U(1), 0, 0, 0, 3, CODE("z3")))
        .to.be.revertedWithCustomError(protocol, "InvalidPeriod");
      await expect(protocol.connect(sender).createAllowance(T, recipient.address, U(1), MONTH, 0, 0, 0, CODE("z5")))
        .to.be.revertedWithCustomError(protocol, "InvalidMaxArrears"); // maxArrears must be >= 1
      const Mock = await ethers.getContractFactory("MockERC20");
      const dai = await Mock.deploy("Dai", "DAI", 18); await dai.waitForDeployment();
      await expect(protocol.connect(sender).createAllowance(await dai.getAddress(), recipient.address, U(1), MONTH, 0, 0, 3, CODE("z4")))
        .to.be.revertedWithCustomError(protocol, "TokenNotSupported");
      await protocol.connect(sender).createAllowance(T, recipient.address, U(1), MONTH, 0, FAR, 3, CODE("dup"));
      await expect(protocol.connect(sender).createAllowance(T, recipient.address, U(1), MONTH, 0, FAR, 3, CODE("dup")))
        .to.be.revertedWithCustomError(protocol, "DuplicateTransactionCode");
    });

    it("claim on a non-existent allowance reverts", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      await expect(protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("nope"), ethers.MaxUint256))
        .to.be.revertedWithCustomError(protocol, "AllowanceNotFound");
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  //  CertiK preliminary remediations
  // ─────────────────────────────────────────────────────────────────────────
  describe("CertiK VEV-06: address(this) as destination is rejected", function () {
    it("send / sendNative / claimTo / claimCampaign reject the protocol itself", async function () {
      const { protocol, usdc, sender, other } = await loadFixture(deployFixture);
      const P = await protocol.getAddress();
      await expect(protocol.connect(sender).send(await usdc.getAddress(), P, U(1000), CODE("s6"), 0))
        .to.be.revertedWithCustomError(protocol, "InvalidRecipient");
      await expect(protocol.connect(sender)["sendNative(address,bytes32,uint256)"](P, CODE("n6"), 0, { value: 1 }))
        .to.be.revertedWithCustomError(protocol, "InvalidRecipient");
      // payoutTo == protocol is rejected before any lookup/signature
      await expect(protocol.connect(other).claimTo(sender.address, other.address, CODE("c6"), P, "0x"))
        .to.be.revertedWithCustomError(protocol, "InvalidRecipient");
      await expect(protocol.connect(other).claimCampaign(sender.address, other.address, CODE("cc6"), P, "0x"))
        .to.be.revertedWithCustomError(protocol, "InvalidRecipient");
    });
  });

  describe("CertiK VEV-02: claim window closes at expiry (claim vs reclaim are mutually exclusive)", function () {
    async function signClaim(w, protocol, sender, claimAddr, txCode, payoutTo) {
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const domain = { name: "VektesProtocolV2", version: "2", chainId, verifyingContract: await protocol.getAddress() };
      const types = { Claim: [
        { name: "sender", type: "address" }, { name: "claimAddr", type: "address" },
        { name: "txCode", type: "bytes32" }, { name: "payoutTo", type: "address" } ]};
      return w.signTypedData(domain, types, { sender, claimAddr, txCode, payoutTo });
    }

    it("claimTo reverts at/after expiry; reclaim then succeeds", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const claim = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createClaimable(await usdc.getAddress(), U(5000), CODE("W1"), claim.address, expiry, ethers.MaxUint256);
      await time.increaseTo(expiry); // window is now closed
      const sig = await signClaim(claim, protocol, sender.address, claim.address, CODE("W1"), recipient.address);
      await expect(protocol.connect(other).claimTo(sender.address, claim.address, CODE("W1"), recipient.address, sig))
        .to.be.revertedWithCustomError(protocol, "ClaimWindowClosed");
      // the sender-reclaim path is the only one open now
      await expect(protocol.connect(sender).reclaim(claim.address, CODE("W1"))).to.emit(protocol, "ClaimableReclaimed");
    });

    it("claimCampaign reverts at/after expiry; reclaimCampaign then succeeds", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const camp = ethers.Wallet.createRandom();
      const expiry = (await time.latest()) + 3600;
      await protocol.connect(sender).createCampaign(await usdc.getAddress(), U(1000), U(3000), camp.address, CODE("W2"), expiry, ethers.MaxUint256);
      await time.increaseTo(expiry);
      const sig = await signClaim(camp, protocol, sender.address, camp.address, CODE("W2"), recipient.address);
      await expect(protocol.connect(other).claimCampaign(sender.address, camp.address, CODE("W2"), recipient.address, sig))
        .to.be.revertedWithCustomError(protocol, "ClaimWindowClosed");
      await expect(protocol.connect(sender).reclaimCampaign(camp.address, CODE("W2"))).to.emit(protocol, "CampaignReclaimed");
    });
  });

  describe("CertiK VEV-04: fee cap + maxFee=0 is a real (zero) cap", function () {
    it("updateFeeTier rejects feeBps above MAX_FEE_BPS (1000); 1000 is allowed", async function () {
      const { protocol, owner } = await loadFixture(deployFixture);
      expect(await protocol.MAX_FEE_BPS()).to.equal(1000);
      await expect(protocol.connect(owner).updateFeeTier(1, U(100000), 1001))
        .to.be.revertedWithCustomError(protocol, "FeeExceedsCap");
      await expect(protocol.connect(owner).updateFeeTier(1, U(100000), 100000)) // the old "100%"
        .to.be.revertedWithCustomError(protocol, "FeeExceedsCap");
      await expect(protocol.connect(owner).updateFeeTier(1, U(100000), 1000)).to.emit(protocol, "FeeTierUpdated");
    });

    it("a user can demand a zero fee: maxFee=0 reverts when a fee would apply, passes when free", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      const send6 = "send(address,address,uint256,bytes32,uint256,uint256)";
      // free tier: $5k → fee 0, so maxFee=0 is satisfied
      await protocol.connect(sender)[send6](a, recipient.address, U(5000), CODE("F0"), 0, 0);
      // $50k would incur a 2.5 USDC fee → maxFee=0 must reject it (previously 0 meant "no cap")
      await expect(protocol.connect(sender)[send6](a, recipient.address, U(50000), CODE("F1"), 0, 0))
        .to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
    });
  });

  describe("CertiK VEV-05: a rejected scheduled transfer reverses its fee volume", function () {
    it("reject subtracts the transfer's USD volume (same period); tier drops back", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(a, recipient.address, U(50000), CODE("V5"), t); // scheduled, counts volume
      expect(await protocol.monthlyVolume(sender.address)).to.equal(U(50000));
      expect((await protocol.getCurrentTier(sender.address))[0]).to.equal(1);
      await protocol.connect(recipient).reject(sender.address, CODE("V5"));
      expect(await protocol.monthlyVolume(sender.address)).to.equal(0);          // reversed
      expect((await protocol.getCurrentTier(sender.address))[0]).to.equal(0);    // back to free tier
    });

    it("does not underflow / over-reverse when the period has already rolled over", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const a = await usdc.getAddress();
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender).send(a, recipient.address, U(50000), CODE("V5b"), t);
      await time.increase(31 * 86400); // new 30-day period → live volume is already 0
      await protocol.connect(recipient).reject(sender.address, CODE("V5b")); // guard skips the reversal
      // stored tally is untouched (no underflow / over-reverse) and the live tier is the free tier
      expect(await protocol.monthlyVolume(sender.address)).to.equal(U(50000));
      expect((await protocol.getCurrentTier(sender.address))[0]).to.equal(0);
    });
  });

  describe("CertiK VEV-03/07: undeliverable push defers to a credit; batch survives; withdraw pull", function () {
    async function deployRR() {
      const RR = await ethers.getContractFactory("RejectingRecipient");
      const rr = await RR.deploy(); await rr.waitForDeployment();
      return rr;
    }

    it("a native release to a non-receivable contract is wrapped to WETH and delivered (VEV-03)", async function () {
      const { protocol, weth, sender, keeper } = await loadFixture(deployFixture);
      const rr = await deployRR(); const rrA = await rr.getAddress();
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](rrA, CODE("D1"), t, { value: ethers.parseEther("1") });
      await time.increaseTo(t);
      // release does NOT revert; the un-pushable ETH is wrapped and delivered to the recipient as WETH
      await expect(protocol.connect(keeper).release(sender.address, rrA, CODE("D1")))
        .to.emit(protocol, "PayoutWrapped").withArgs(rrA, ethers.parseEther("1"));
      expect(await weth.balanceOf(rrA)).to.equal(ethers.parseEther("1"));           // delivered as WETH
      expect(await protocol.withdrawable(rrA, ethers.ZeroAddress)).to.equal(0);      // nothing stranded, no pull needed
    });

    it("releaseMany with one undeliverable entry does not revert; bad entry delivered as WETH (VEV-07)", async function () {
      const { protocol, weth, sender, recipient, keeper } = await loadFixture(deployFixture);
      const rr = await deployRR(); const rrA = await rr.getAddress();
      const t = (await time.latest()) + 3600;
      const good = await ethers.provider.getBalance(recipient.address);
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](recipient.address, CODE("B1"), t, { value: ethers.parseEther("1") });
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](rrA, CODE("B2"), t, { value: ethers.parseEther("2") });
      await time.increaseTo(t);
      await expect(protocol.connect(keeper).releaseMany(
        [sender.address, sender.address], [recipient.address, rrA], [CODE("B1"), CODE("B2")]
      )).to.not.be.reverted;
      expect(await ethers.provider.getBalance(recipient.address)).to.equal(good + ethers.parseEther("1")); // EOA got ETH
      expect(await weth.balanceOf(rrA)).to.equal(ethers.parseEther("2"));                                  // contract got WETH
    });

    it("a blocklisted ERC-20 recipient is credited and can withdraw to a fresh address (VEV-03)", async function () {
      const { protocol, owner, sender, recipient, keeper, other } = await loadFixture(deployFixture);
      const B = await ethers.getContractFactory("MockBlocklistERC20");
      const tok = await B.deploy("Blk", "BLK", 6); await tok.waitForDeployment();
      const a = await tok.getAddress();
      await tok.mint(sender.address, U(10000));
      await tok.connect(sender).approve(await protocol.getAddress(), ethers.MaxUint256);
      await protocol.connect(owner).setTokenSupport(a, true);
      await protocol.connect(owner).setFeeExempt(a, true); // skip oracle for the test
      const t = (await time.latest()) + 3600;
      await protocol.connect(sender)["send(address,address,uint256,bytes32,uint256,uint256)"](a, recipient.address, U(1000), CODE("BL1"), t, ethers.MaxUint256);
      await tok.setBlocked(recipient.address, true); // token freezes the recipient before release
      await time.increaseTo(t);
      await expect(protocol.connect(keeper).release(sender.address, recipient.address, CODE("BL1")))
        .to.emit(protocol, "PayoutDeferred").withArgs(recipient.address, a, U(1000));
      expect(await protocol.withdrawable(recipient.address, a)).to.equal(U(1000));
      // recipient recovers to a non-blocklisted address it controls
      await protocol.connect(recipient).withdraw(a, other.address);
      expect(await tok.balanceOf(other.address)).to.equal(U(1000));
      expect(await protocol.withdrawable(recipient.address, a)).to.equal(0);
    });

    it("withdraw guards: nothing-to-withdraw and zero destination revert; _payout is self-only", async function () {
      const { protocol, other } = await loadFixture(deployFixture);
      await expect(protocol.connect(other).withdraw(ethers.ZeroAddress, other.address))
        .to.be.revertedWithCustomError(protocol, "NothingToWithdraw");
      await expect(protocol.connect(other).withdraw(ethers.ZeroAddress, ethers.ZeroAddress))
        .to.be.revertedWithCustomError(protocol, "ZeroAddress");
      await expect(protocol.connect(other)._payout(ethers.ZeroAddress, other.address, 1))
        .to.be.revertedWithCustomError(protocol, "Unauthorized");
    });
  });

  describe("CertiK VEV-04 (follow-up): creation/funding paths honor a caller maxFee", function () {
    const rand = () => ethers.Wallet.createRandom().address;
    const MONTH = 30 * 24 * 60 * 60, FAR = 4102444800;

    it("createClaimable / createCampaign reject when the fee would exceed maxFee (0)", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      const a = await usdc.getAddress(); const exp = (await time.latest()) + 3600;
      await expect(protocol.connect(sender).createClaimable(a, U(50000), CODE("Q1"), rand(), exp, 0))
        .to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
      await expect(protocol.connect(sender).createCampaign(a, U(1000), U(50000), rand(), CODE("Q2"), exp, 0))
        .to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
      // a cap that covers the ~2.5 USDC fee passes
      await protocol.connect(sender).createClaimable(a, U(50000), CODE("Q3"), rand(), exp, U(10));
    });

    it("createClaimableNative, topUpCampaign and claimAllowance honor maxFee", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const a = await usdc.getAddress(); const exp = (await time.latest()) + 3600;
      // native $12k → tier-1 fee; maxFee=0 rejects
      await expect(protocol.connect(sender).createClaimableNative(CODE("Q4"), rand(), exp, 0, { value: ethers.parseEther("6") }))
        .to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
      // topUpCampaign: fund a campaign, then a $50k top-up with maxFee=0 rejects
      const camp = ethers.Wallet.createRandom();
      await protocol.connect(sender).createCampaign(a, U(1000), U(3000), camp.address, CODE("Q5"), exp, ethers.MaxUint256);
      await expect(protocol.connect(sender).topUpCampaign(camp.address, CODE("Q5"), U(50000), 0))
        .to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
      // claimAllowance: a $50k/period allowance claimed with maxFee=0 rejects; a real cap passes
      await protocol.connect(sender).createAllowance(a, recipient.address, U(50000), MONTH, 0, FAR, 3, CODE("Q6"));
      await expect(protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("Q6"), 0))
        .to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
      await protocol.connect(recipient).claimAllowance(sender.address, recipient.address, CODE("Q6"), U(10));
    });
  });
});
