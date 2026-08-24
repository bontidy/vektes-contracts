const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("VektesProtocol", function () {
  // ================================================================
  // FIXTURES
  // ================================================================

  async function deployFixture() {
    const [owner, sender, recipient, treasury, other] = await ethers.getSigners();

    // Deploy mock ERC-20 tokens
    const MockToken = await ethers.getContractFactory("MockERC20");
    const usdc = await MockToken.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    const weth = await MockToken.deploy("Wrapped Ether", "WETH", 18);
    await weth.waitForDeployment();

    // Deploy VektesProtocol
    const VektesProtocol = await ethers.getContractFactory("VektesProtocol");
    const protocol = await VektesProtocol.deploy(treasury.address);
    await protocol.waitForDeployment();

    // Configure: whitelist tokens
    await protocol.setTokenSupport(await usdc.getAddress(), true);
    await protocol.setTokenSupport(await weth.getAddress(), true);

    // Configure: USD price feeds (Chainlink-style, 8 decimals)
    const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
    const usdcFeed = await MockAgg.deploy(8, 1_00000000);        // $1.00
    const wethFeed = await MockAgg.deploy(8, 2000_00000000);     // $2,000
    const ethFeed = await MockAgg.deploy(8, 2000_00000000);      // $2,000
    await usdcFeed.waitForDeployment();
    await wethFeed.waitForDeployment();
    await ethFeed.waitForDeployment();
    await protocol.setPriceFeed(await usdc.getAddress(), await usdcFeed.getAddress(), 86400);
    await protocol.setPriceFeed(await weth.getAddress(), await wethFeed.getAddress(), 3600);
    await protocol.setPriceFeed(ethers.ZeroAddress, await ethFeed.getAddress(), 3600);

    // Fee token ($VEK, 18 decimals) + its USD feed ($1). Protocol fees are charged in $VEK.
    const vek = await MockToken.deploy("Vektes", "VEK", 18);
    await vek.waitForDeployment();
    const vekFeed = await MockAgg.deploy(8, 1_00000000); // $1.00
    await vekFeed.waitForDeployment();
    await protocol.setFeeToken(await vek.getAddress());
    await protocol.setPriceFeed(await vek.getAddress(), await vekFeed.getAddress(), 3600);

    // Mint tokens to sender (and give sender + other $VEK for fees)
    const usdcAmount = ethers.parseUnits("1000000", 6);
    await usdc.mint(sender.address, usdcAmount);
    await usdc.connect(sender).approve(await protocol.getAddress(), ethers.MaxUint256);

    const wethAmount = ethers.parseUnits("1000", 18);
    await weth.mint(sender.address, wethAmount);
    await weth.connect(sender).approve(await protocol.getAddress(), ethers.MaxUint256);

    for (const s of [sender, other]) {
      await vek.mint(s.address, ethers.parseUnits("1000000", 18));
      await vek.connect(s).approve(await protocol.getAddress(), ethers.MaxUint256);
    }

    return { protocol, usdc, weth, vek, owner, sender, recipient, treasury, other };
  }

  // ================================================================
  // DEPLOYMENT
  // ================================================================

  describe("Deployment", function () {
    it("Should set the correct treasury", async function () {
      const { protocol, treasury } = await loadFixture(deployFixture);
      expect(await protocol.treasury()).to.equal(treasury.address);
    });

    it("Should initialize with default fee tiers", async function () {
      const { protocol } = await loadFixture(deployFixture);
      const tier0 = await protocol.feeTiers(0);
      expect(tier0.threshold).to.equal(ethers.parseUnits("10000", 6));
      expect(tier0.feeBps).to.equal(0);
    });

    it("Should start with 0 total transfers", async function () {
      const { protocol } = await loadFixture(deployFixture);
      expect(await protocol.totalTransfers()).to.equal(0);
    });
  });

  // ================================================================
  // INSTANT TRANSFERS
  // ================================================================

  describe("Instant Transfers", function () {
    it("Should execute instant transfer when settlement date is 0", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("5000", 6);
      const txCode = ethers.encodeBytes32String("INV-001");

      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address, amount, txCode, 0
        )
      ).to.emit(protocol, "InstantTransfer");

      expect(await usdc.balanceOf(recipient.address)).to.equal(amount);
    });

    it("Should execute instant transfer when settlement date is in the past", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 6);
      const txCode = ethers.encodeBytes32String("INV-002");
      const pastDate = Math.floor(Date.now() / 1000) - 86400;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, pastDate
      );

      expect(await usdc.balanceOf(recipient.address)).to.equal(amount);
    });

    it("Should handle native ETH instant transfers", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1.0");
      const txCode = ethers.encodeBytes32String("ETH-001");

      const recipientBalBefore = await ethers.provider.getBalance(recipient.address);

      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](
        recipient.address, txCode, 0, { value: amount }
      );

      const recipientBalAfter = await ethers.provider.getBalance(recipient.address);
      expect(recipientBalAfter - recipientBalBefore).to.equal(amount);
    });

    it("Should increment totalTransfers", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      
      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address,
        ethers.parseUnits("100", 6),
        ethers.encodeBytes32String("COUNT-001"), 0
      );

      expect(await protocol.totalTransfers()).to.equal(1);
    });
  });

  // ================================================================
  // SCHEDULED SETTLEMENTS
  // ================================================================

  describe("Scheduled Settlements", function () {
    it("Should lock funds until settlement date", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("5000", 6);
      const txCode = ethers.encodeBytes32String("SCHED-001");
      const futureDate = (await time.latest()) + 86400 * 7;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, futureDate
      );

      expect(await usdc.balanceOf(recipient.address)).to.equal(0);

      const transfer = await protocol.getTransfer(sender.address, recipient.address, txCode);
      expect(transfer.amount).to.equal(amount);
      expect(transfer.settlementDate).to.equal(futureDate);
      expect(transfer.claimed).to.equal(false);
    });

    it("Should NOT allow claim before settlement date", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("5000", 6);
      const txCode = ethers.encodeBytes32String("SCHED-002");
      const futureDate = (await time.latest()) + 86400 * 7;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, futureDate
      );

      await expect(
        protocol.connect(recipient).claim(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "SettlementDateNotReached");
    });

    it("Should allow claim AFTER settlement date", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("5000", 6);
      const txCode = ethers.encodeBytes32String("SCHED-003");
      const futureDate = (await time.latest()) + 86400 * 7;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, futureDate
      );

      await time.increase(86400 * 8);

      await expect(
        protocol.connect(recipient).claim(sender.address, txCode)
      ).to.emit(protocol, "TransferClaimed");

      expect(await usdc.balanceOf(recipient.address)).to.equal(amount);
    });

    it("Should NOT allow double claim", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("5000", 6);
      const txCode = ethers.encodeBytes32String("SCHED-004");
      const futureDate = (await time.latest()) + 86400;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, futureDate
      );

      await time.increase(86400 * 2);
      await protocol.connect(recipient).claim(sender.address, txCode);

      await expect(
        protocol.connect(recipient).claim(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "AlreadyClaimed");
    });

    it("Should only allow recipient to claim", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("5000", 6);
      const txCode = ethers.encodeBytes32String("SCHED-005");
      const futureDate = (await time.latest()) + 86400;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, futureDate
      );

      await time.increase(86400 * 2);

      await expect(
        protocol.connect(other).claim(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "TransferNotFound");
    });

    it("Should handle native ETH scheduled transfers", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("2.0");
      const txCode = ethers.encodeBytes32String("ETH-SCHED-001");
      const futureDate = (await time.latest()) + 86400 * 3;

      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](
        recipient.address, txCode, futureDate, { value: amount }
      );

      await time.increase(86400 * 4);

      const balBefore = await ethers.provider.getBalance(recipient.address);
      await protocol.connect(recipient).claim(sender.address, txCode);
      const balAfter = await ethers.provider.getBalance(recipient.address);

      // Balance increased (minus gas cost for claim tx)
      expect(balAfter).to.be.greaterThan(balBefore);
    });
  });

  // ================================================================
  // DEDUPLICATION
  // ================================================================

  describe("Deduplication", function () {
    it("Should reject duplicate tx code for same sender->recipient", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 6);
      const txCode = ethers.encodeBytes32String("DUP-001");

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, 0
      );

      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address, amount, txCode, 0
        )
      ).to.be.revertedWithCustomError(protocol, "DuplicateTransactionCode");
    });

    it("Should allow same tx code for DIFFERENT recipients", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 6);
      const txCode = ethers.encodeBytes32String("MULTI-001");

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, 0
      );

      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), other.address, amount, txCode, 0
        )
      ).to.not.be.reverted;
    });

    it("Should correctly report used codes", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = ethers.encodeBytes32String("CHECK-001");

      expect(await protocol.isCodeUsed(sender.address, recipient.address, txCode)).to.equal(false);

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, ethers.parseUnits("100", 6), txCode, 0
      );

      expect(await protocol.isCodeUsed(sender.address, recipient.address, txCode)).to.equal(true);
    });

    it("Should allow different senders to use same code to same recipient", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 6);
      const txCode = ethers.encodeBytes32String("SAME-CODE");

      // Mint tokens for 'other' sender
      await usdc.mint(other.address, amount);
      await usdc.connect(other).approve(await protocol.getAddress(), ethers.MaxUint256);

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, 0
      );

      // Different sender, same code, same recipient - should work
      await expect(
        protocol.connect(other).send(
          await usdc.getAddress(), recipient.address, amount, txCode, 0
        )
      ).to.not.be.reverted;
    });
  });

  // ================================================================
  // TIERED FEES
  // ================================================================

  describe("Tiered Fees", function () {
    it("Should charge 0% for volume under $10K", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("5000", 6);
      const txCode = ethers.encodeBytes32String("FEE-001");

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, 0
      );

      expect(await usdc.balanceOf(recipient.address)).to.equal(amount);
    });

    it("Should charge fees in $VEK for volume above $10K (recipient gets full amount)", async function () {
      const { protocol, usdc, vek, sender, recipient, treasury } = await loadFixture(deployFixture);

      // Fill free tier
      const freeAmount = ethers.parseUnits("10000", 6);
      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, freeAmount,
        ethers.encodeBytes32String("FEE-2a"), 0
      );

      // Next transfer incurs tier-1 fee (0.005%), charged in $VEK, not skimmed from USDC.
      const paidAmount = ethers.parseUnits("50000", 6);
      const vekBefore = await vek.balanceOf(sender.address);
      const treasVekBefore = await vek.balanceOf(treasury.address);
      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, paidAmount,
        ethers.encodeBytes32String("FEE-2b"), 0
      );

      // Recipient receives the FULL amount of both transfers — no USDC deducted.
      expect(await usdc.balanceOf(recipient.address)).to.equal(freeAmount + paidAmount);

      // Fee = $50,000 * 0.005% = $2.50 -> 2.5 $VEK (at $1). Burn 50% / treasury 50%.
      const expectedFeeVek = ethers.parseEther("2.5");
      expect(vekBefore - (await vek.balanceOf(sender.address))).to.equal(expectedFeeVek);
      expect(await vek.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(expectedFeeVek / 2n);
      expect((await vek.balanceOf(treasury.address)) - treasVekBefore).to.equal(expectedFeeVek / 2n);
    });

    it("Should preview fees (in $VEK) correctly, counting the tx toward its own tier", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      const usdcAddr = await usdc.getAddress();

      // Under $10k in a single tx -> free tier -> 0.
      expect(await protocol.previewFee(sender.address, usdcAddr, ethers.parseUnits("5000", 6))).to.equal(0);

      // $50k in one tx crosses into tier 1 (the transfer counts toward its own tier),
      // matching what send() actually charges: 0.005% of $50k = $2.50 -> 2.5 VEK.
      expect(await protocol.previewFee(sender.address, usdcAddr, ethers.parseUnits("50000", 6)))
        .to.equal(ethers.parseEther("2.5"));
    });

    it("Should return correct current tier", async function () {
      const { protocol, sender } = await loadFixture(deployFixture);
      
      const [tierIndex, feeBps] = await protocol.getCurrentTier(sender.address);
      expect(tierIndex).to.equal(0); // Free tier
      expect(feeBps).to.equal(0);
    });
  });

  // ================================================================
  // BATCH CLAIM
  // ================================================================

  describe("Batch Claim", function () {
    it("Should claim multiple transfers at once", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 6);
      const futureDate = (await time.latest()) + 86400;

      const codes = [
        ethers.encodeBytes32String("BATCH-001"),
        ethers.encodeBytes32String("BATCH-002"),
        ethers.encodeBytes32String("BATCH-003"),
      ];

      for (const code of codes) {
        await protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address, amount, code, futureDate
        );
      }

      await time.increase(86400 * 2);

      await protocol.connect(recipient).batchClaim(
        [sender.address, sender.address, sender.address],
        codes
      );

      expect(await usdc.balanceOf(recipient.address)).to.equal(amount * 3n);
    });

    it("Should batch-claim native ETH transfers", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const futureDate = (await time.latest()) + 86400;
      const codes = [
        ethers.encodeBytes32String("NBATCH-1"),
        ethers.encodeBytes32String("NBATCH-2"),
      ];
      for (const code of codes) {
        await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](
          recipient.address, code, futureDate, { value: ethers.parseEther("1") }
        );
      }
      await time.increase(86400 * 2);

      const before = await ethers.provider.getBalance(recipient.address);
      await protocol.connect(recipient).batchClaim([sender.address, sender.address], codes);
      const after = await ethers.provider.getBalance(recipient.address);
      expect(after).to.be.greaterThan(before);
    });

    it("Should skip invalid transfers in batch without reverting", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 6);
      const futureDate = (await time.latest()) + 86400;

      // Only create 1 transfer
      const validCode = ethers.encodeBytes32String("VALID");
      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, validCode, futureDate
      );

      await time.increase(86400 * 2);

      // Batch with valid + invalid code
      await expect(
        protocol.connect(recipient).batchClaim(
          [sender.address, sender.address],
          [validCode, ethers.encodeBytes32String("INVALID")]
        )
      ).to.not.be.reverted;

      expect(await usdc.balanceOf(recipient.address)).to.equal(amount);
    });
  });

  // ================================================================
  // VIEW FUNCTIONS
  // ================================================================

  describe("View Functions", function () {
    it("Should report isClaimable correctly", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("1000", 6);
      const txCode = ethers.encodeBytes32String("VIEW-001");
      const futureDate = (await time.latest()) + 86400;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, futureDate
      );

      expect(await protocol.isClaimable(sender.address, recipient.address, txCode)).to.equal(false);
      await time.increase(86400 * 2);
      expect(await protocol.isClaimable(sender.address, recipient.address, txCode)).to.equal(true);
    });

    it("Should return transfer details", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("2500", 6);
      const txCode = ethers.encodeBytes32String("VIEW-002");
      const futureDate = (await time.latest()) + 86400 * 30;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, amount, txCode, futureDate
      );

      const transfer = await protocol.getTransfer(sender.address, recipient.address, txCode);
      expect(transfer.sender).to.equal(sender.address);
      expect(transfer.recipient).to.equal(recipient.address);
      expect(transfer.amount).to.equal(amount);
      expect(transfer.claimed).to.equal(false);
    });
  });

  // ================================================================
  // ADMIN
  // ================================================================

  describe("Admin", function () {
    it("Should allow owner to pause/unpause", async function () {
      const { protocol, usdc, sender, recipient, owner } = await loadFixture(deployFixture);
      
      await protocol.connect(owner).pause();
      
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("PAUSE-001"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "EnforcedPause");

      await protocol.connect(owner).unpause();
      
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("PAUSE-001"), 0
        )
      ).to.not.be.reverted;
    });

    it("Should reject non-owner admin calls", async function () {
      const { protocol, other } = await loadFixture(deployFixture);
      
      await expect(
        protocol.connect(other).pause()
      ).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    });

    it("Should allow updating fee tiers", async function () {
      const { protocol, owner } = await loadFixture(deployFixture);
      
      await protocol.connect(owner).updateFeeTier(0, ethers.parseUnits("20000", 6), 0);
      const tier = await protocol.feeTiers(0);
      expect(tier.threshold).to.equal(ethers.parseUnits("20000", 6));
    });

    it("Should allow updating treasury", async function () {
      const { protocol, owner, other } = await loadFixture(deployFixture);
      
      await protocol.connect(owner).setTreasury(other.address);
      expect(await protocol.treasury()).to.equal(other.address);
    });

    it("Should allow updating burn percentage", async function () {
      const { protocol, owner } = await loadFixture(deployFixture);
      
      await protocol.connect(owner).setBurnPercentage(70);
      expect(await protocol.burnPercentage()).to.equal(70);
    });
  });

  // ================================================================
  // SECURITY
  // ================================================================

  describe("Security", function () {
    it("Should reject zero amount", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address, 0,
          ethers.encodeBytes32String("ZERO"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "ZeroAmount");
    });

    it("Should reject zero address recipient", async function () {
      const { protocol, usdc, sender } = await loadFixture(deployFixture);
      
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), ethers.ZeroAddress,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("ZERO-ADDR"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "ZeroAddress");
    });

    it("Should reject unsupported tokens", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const fakeToken = "0x0000000000000000000000000000000000000001";
      
      await expect(
        protocol.connect(sender).send(
          fakeToken, recipient.address,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("UNSUPPORTED"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "TokenNotSupported");
    });

    it("Should NOT allow sender to cancel a transfer", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = ethers.encodeBytes32String("NO-CANCEL");
      const futureDate = (await time.latest()) + 86400 * 30;

      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address,
        ethers.parseUnits("5000", 6), txCode, futureDate
      );

      // No cancel function exists - sender cannot claim their own transfer
      await expect(
        protocol.connect(sender).claim(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "TransferNotFound");
    });

    it("Should reject zero value native transfers", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      
      await expect(
        protocol.connect(sender)["sendNative(address,bytes32,uint256)"](
          recipient.address, ethers.encodeBytes32String("ZERO-ETH"), 0,
          { value: 0 }
        )
      ).to.be.revertedWithCustomError(protocol, "ZeroAmount");
    });
  });

  // ================================================================
  // MULTI-ASSET
  // ================================================================

  describe("Multi-Asset Support", function () {
    it("Should handle multiple token types", async function () {
      const { protocol, usdc, weth, sender, recipient } = await loadFixture(deployFixture);

      // Send USDC
      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address,
        ethers.parseUnits("1000", 6),
        ethers.encodeBytes32String("USDC-001"), 0
      );

      // Send WETH ($2,000) — keeps sender's cumulative volume under the $10K free tier
      await protocol.connect(sender).send(
        await weth.getAddress(), recipient.address,
        ethers.parseUnits("1", 18),
        ethers.encodeBytes32String("WETH-001"), 0
      );

      expect(await usdc.balanceOf(recipient.address)).to.equal(ethers.parseUnits("1000", 6));
      expect(await weth.balanceOf(recipient.address)).to.equal(ethers.parseUnits("1", 18));
    });

    it("Should require explicit whitelisting (curated only; no open mode)", async function () {
      const { protocol, owner, sender, recipient } = await loadFixture(deployFixture);

      const MockToken = await ethers.getContractFactory("MockERC20");
      const randomToken = await MockToken.deploy("Random", "RND", 18);
      await randomToken.waitForDeployment();
      await randomToken.mint(sender.address, ethers.parseEther("1000"));
      await randomToken.connect(sender).approve(await protocol.getAddress(), ethers.MaxUint256);

      const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
      const rndFeed = await MockAgg.deploy(8, 1_00000000); // $1.00
      await rndFeed.waitForDeployment();
      await protocol.connect(owner).setPriceFeed(await randomToken.getAddress(), await rndFeed.getAddress(), 86400);

      // Not whitelisted -> rejected (open mode was removed for VEK-04/VEK-05).
      await expect(
        protocol.connect(sender).send(
          await randomToken.getAddress(), recipient.address,
          ethers.parseEther("100"),
          ethers.encodeBytes32String("RND-001"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "TokenNotSupported");

      // After explicit whitelisting -> works.
      await protocol.connect(owner).setTokenSupport(await randomToken.getAddress(), true);
      await expect(
        protocol.connect(sender).send(
          await randomToken.getAddress(), recipient.address,
          ethers.parseEther("100"),
          ethers.encodeBytes32String("RND-001"), 0
        )
      ).to.not.be.reverted;
    });
  });

  // ================================================================
  // PRICE ORACLE & USD FEE TIERS
  // ================================================================

  describe("Price Oracle & USD Fee Tiers", function () {
    async function newFeed(dec, answer) {
      const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
      const f = await MockAgg.deploy(dec, answer);
      await f.waitForDeployment();
      return f;
    }

    it("Should revert when the token has no price feed", async function () {
      const { protocol, owner, sender, recipient } = await loadFixture(deployFixture);
      const MockToken = await ethers.getContractFactory("MockERC20");
      const tkn = await MockToken.deploy("NoFeed", "NOF", 18);
      await tkn.waitForDeployment();
      await protocol.connect(owner).setTokenSupport(await tkn.getAddress(), true);
      await tkn.mint(sender.address, ethers.parseEther("100"));
      await tkn.connect(sender).approve(await protocol.getAddress(), ethers.MaxUint256);

      await expect(
        protocol.connect(sender).send(
          await tkn.getAddress(), recipient.address,
          ethers.parseEther("10"),
          ethers.encodeBytes32String("NOFEED-1"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "PriceFeedNotSet");
    });

    it("Should revert on a non-positive price", async function () {
      const { protocol, owner, sender, recipient, usdc } = await loadFixture(deployFixture);
      const badFeed = await newFeed(8, 0); // price = 0
      await protocol.connect(owner).setPriceFeed(await usdc.getAddress(), await badFeed.getAddress(), 86400);

      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("BADPRICE-1"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "InvalidPrice");
    });

    it("Should revert on a stale price", async function () {
      const { protocol, owner, sender, recipient, usdc } = await loadFixture(deployFixture);
      const staleFeed = await newFeed(8, 1_00000000); // $1
      const now = await time.latest();
      await staleFeed.setUpdatedAt(now - 25 * 60 * 60); // 25h old > 24h threshold
      await protocol.connect(owner).setPriceFeed(await usdc.getAddress(), await staleFeed.getAddress(), 86400);

      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("STALE-1"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "StalePrice");
    });

    it("Should accept a price within the staleness window", async function () {
      const { protocol, owner, sender, recipient, usdc } = await loadFixture(deployFixture);
      const freshFeed = await newFeed(8, 1_00000000);
      const now = await time.latest();
      await freshFeed.setUpdatedAt(now - 60); // 1 min old
      await protocol.connect(owner).setPriceFeed(await usdc.getAddress(), await freshFeed.getAddress(), 86400);

      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("FRESH-1"), 0
        )
      ).to.not.be.reverted;
    });

    it("Should select the same USD tier + $VEK fee regardless of token decimals (6 vs 18)", async function () {
      const { protocol, vek, sender, other, recipient, usdc, weth } = await loadFixture(deployFixture);
      await usdc.mint(other.address, ethers.parseUnits("1000000", 6));
      await usdc.connect(other).approve(await protocol.getAddress(), ethers.MaxUint256);

      // Sender: 6 WETH @ $2,000 = $12,000 -> tier 1 (0.005%). Recipient gets full 6 WETH.
      const sVekBefore = await vek.balanceOf(sender.address);
      await protocol.connect(sender).send(
        await weth.getAddress(), recipient.address,
        ethers.parseUnits("6", 18),
        ethers.encodeBytes32String("DEC-WETH"), 0
      );
      expect(await weth.balanceOf(recipient.address)).to.equal(ethers.parseUnits("6", 18));
      const sFeeVek = sVekBefore - (await vek.balanceOf(sender.address));

      // Other: 12,000 USDC @ $1 = $12,000 -> tier 1 (0.005%). Recipient gets full 12,000 USDC.
      const oVekBefore = await vek.balanceOf(other.address);
      await protocol.connect(other).send(
        await usdc.getAddress(), recipient.address,
        ethers.parseUnits("12000", 6),
        ethers.encodeBytes32String("DEC-USDC"), 0
      );
      expect(await usdc.balanceOf(recipient.address)).to.equal(ethers.parseUnits("12000", 6));
      const oFeeVek = oVekBefore - (await vek.balanceOf(other.address));

      // Same $12,000 USD value -> identical $VEK fee (0.005% * $12,000 = $0.60 -> 0.6 VEK).
      expect(sFeeVek).to.equal(ethers.parseEther("0.6"));
      expect(oFeeVek).to.equal(ethers.parseEther("0.6"));

      const [tierS] = await protocol.getCurrentTier(sender.address);
      const [tierO] = await protocol.getCurrentTier(other.address);
      expect(tierS).to.equal(1);
      expect(tierO).to.equal(1);
    });

    it("Should convert native ETH via its feed for tier selection", async function () {
      const { protocol, vek, sender, recipient } = await loadFixture(deployFixture);
      // 6 ETH @ $2,000 = $12,000 -> tier 1; fee charged in $VEK, native delivered in full.
      const amount = ethers.parseEther("6");
      const recipBefore = await ethers.provider.getBalance(recipient.address);
      const vekBefore = await vek.balanceOf(sender.address);
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](
        recipient.address, ethers.encodeBytes32String("ETH-DEC"), 0, { value: amount }
      );
      expect((await ethers.provider.getBalance(recipient.address)) - recipBefore).to.equal(amount);
      expect(vekBefore - (await vek.balanceOf(sender.address))).to.equal(ethers.parseEther("0.6"));
      const [tier] = await protocol.getCurrentTier(sender.address);
      expect(tier).to.equal(1);
    });

    it("Should keep a sub-$10K transfer in the free tier (no fee)", async function () {
      const { protocol, sender, recipient, weth } = await loadFixture(deployFixture);
      // 4 WETH @ $2,000 = $8,000 < $10K -> free
      await protocol.connect(sender).send(
        await weth.getAddress(), recipient.address,
        ethers.parseUnits("4", 18),
        ethers.encodeBytes32String("FREE-WETH"), 0
      );
      expect(await weth.balanceOf(recipient.address)).to.equal(ethers.parseUnits("4", 18));
    });

    it("Should only allow owner to set price feeds and threshold", async function () {
      const { protocol, other, usdc } = await loadFixture(deployFixture);
      await expect(
        protocol.connect(other).setPriceFeed(await usdc.getAddress(), ethers.ZeroAddress, 0)
      ).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
      await expect(
        protocol.connect(other).setStalePriceThreshold(await usdc.getAddress(), 3600)
      ).to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    });

    it("Should reject a zero staleness threshold", async function () {
      const { protocol, owner, usdc } = await loadFixture(deployFixture);
      await expect(
        protocol.connect(owner).setStalePriceThreshold(await usdc.getAddress(), 0)
      ).to.be.revertedWith("Zero threshold");
    });

    it("Should respect an updated staleness threshold", async function () {
      const { protocol, owner, sender, recipient, usdc } = await loadFixture(deployFixture);
      const feed = await newFeed(8, 1_00000000);
      const now = await time.latest();
      await feed.setUpdatedAt(now - 2 * 60 * 60); // 2h old
      await protocol.connect(owner).setPriceFeed(await usdc.getAddress(), await feed.getAddress(), 86400);
      await protocol.connect(owner).setStalePriceThreshold(await usdc.getAddress(), 60 * 60); // tighten to 1h -> stale

      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("THRESH-1"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "StalePrice");
    });

    it("applies a PER-FEED staleness threshold, not one global value (VEK-08)", async function () {
      const { protocol, owner, sender, recipient, usdc, weth } = await loadFixture(deployFixture);
      const now = await time.latest();
      // Both feeds are 2h old; USDC gets a loose 24h window, WETH a tight 1h window.
      const usdcFeed = await newFeed(8, 1_00000000);
      const wethFeed = await newFeed(8, 2000_00000000);
      await usdcFeed.setUpdatedAt(now - 2 * 3600);
      await wethFeed.setUpdatedAt(now - 2 * 3600);
      await protocol.connect(owner).setPriceFeed(await usdc.getAddress(), await usdcFeed.getAddress(), 24 * 3600);
      await protocol.connect(owner).setPriceFeed(await weth.getAddress(), await wethFeed.getAddress(), 3600);

      // USDC within its own 24h window -> OK.
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address, ethers.parseUnits("100", 6),
          ethers.encodeBytes32String("PF-USDC"), 0
        )
      ).to.not.be.reverted;
      // WETH beyond its tighter 1h window -> StalePrice, independent of USDC's window.
      await expect(
        protocol.connect(sender).send(
          await weth.getAddress(), recipient.address, ethers.parseUnits("1", 18),
          ethers.encodeBytes32String("PF-WETH"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "StalePrice");
    });
  });

  // ================================================================
  // FEE TOKEN ($VEK)
  // ================================================================

  describe("Fee Token ($VEK)", function () {
    it("reverts a paid-tier transfer when the fee token is not set", async function () {
      const { protocol, owner, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(owner).setFeeToken(ethers.ZeroAddress); // clear $VEK fee token
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("12000", 6), // $12k -> paid tier -> fee due in $VEK
          ethers.encodeBytes32String("NOFEETOKEN"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "FeeTokenNotSet");
    });

    it("allows a free-tier transfer even with no fee token set", async function () {
      const { protocol, owner, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(owner).setFeeToken(ethers.ZeroAddress);
      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address,
        ethers.parseUnits("5000", 6), // $5k -> free tier, no $VEK required
        ethers.encodeBytes32String("FREE-NOFEETOKEN"), 0
      );
      expect(await usdc.balanceOf(recipient.address)).to.equal(ethers.parseUnits("5000", 6));
    });

    it("requires the sender to approve $VEK for paid-tier fees", async function () {
      const { protocol, vek, usdc, sender, recipient } = await loadFixture(deployFixture);
      // Revoke the sender's $VEK approval -> paid-tier fee pull must fail.
      await vek.connect(sender).approve(await protocol.getAddress(), 0);
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address,
          ethers.parseUnits("12000", 6),
          ethers.encodeBytes32String("NO-VEK-APPROVAL"), 0
        )
      ).to.be.reverted; // ERC20 insufficient allowance
    });

    it("only owner can set the fee token", async function () {
      const { protocol, other } = await loadFixture(deployFixture);
      await expect(protocol.connect(other).setFeeToken(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    });
  });

  // ================================================================
  // FEE SLIPPAGE CAP (maxFeeVek)
  // ================================================================

  describe("Fee Slippage Cap (maxFeeVek)", function () {
    const SEND6 = "send(address,address,uint256,bytes32,uint256,uint256)";
    const NATIVE4 = "sendNative(address,bytes32,uint256,uint256)";

    it("previewFee matches the fee actually charged (safe to use as the cap)", async function () {
      const { protocol, usdc, vek, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("12000", 6); // $12k -> tier 1 (0.005%)
      const quote = await protocol.previewFee(sender.address, await usdc.getAddress(), amount);
      expect(quote).to.equal(ethers.parseEther("0.6")); // 0.005% of $12,000 = $0.60 -> 0.6 VEK

      const vekBefore = await vek.balanceOf(sender.address);
      await protocol.connect(sender)[SEND6](
        await usdc.getAddress(), recipient.address, amount, ethers.encodeBytes32String("CAP-OK"), 0, quote
      );
      expect(vekBefore - (await vek.balanceOf(sender.address))).to.equal(quote);
      expect(await usdc.balanceOf(recipient.address)).to.equal(amount); // full amount delivered
    });

    it("reverts when the fee would exceed maxFeeVek", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("12000", 6);
      const quote = await protocol.previewFee(sender.address, await usdc.getAddress(), amount);
      await expect(
        protocol.connect(sender)[SEND6](
          await usdc.getAddress(), recipient.address, amount,
          ethers.encodeBytes32String("CAP-LOW"), 0, quote - 1n
        )
      ).to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
    });

    it("maxFeeVek = 0 disables the cap", async function () {
      const { protocol, usdc, vek, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseUnits("12000", 6);
      const vekBefore = await vek.balanceOf(sender.address);
      await protocol.connect(sender)[SEND6](
        await usdc.getAddress(), recipient.address, amount, ethers.encodeBytes32String("CAP-ZERO"), 0, 0
      );
      expect(vekBefore - (await vek.balanceOf(sender.address))).to.equal(ethers.parseEther("0.6"));
    });

    it("a free-tier transfer passes even a tiny cap (fee is 0)", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      await protocol.connect(sender)[SEND6](
        await usdc.getAddress(), recipient.address,
        ethers.parseUnits("5000", 6), ethers.encodeBytes32String("CAP-FREE"), 0, 1n
      );
      expect(await usdc.balanceOf(recipient.address)).to.equal(ethers.parseUnits("5000", 6));
    });

    it("enforces the cap on sendNative too", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("6"); // $12k -> tier 1
      const quote = await protocol.previewFee(sender.address, ethers.ZeroAddress, amount);
      // At or above the quote: succeeds.
      await protocol.connect(sender)[NATIVE4](
        recipient.address, ethers.encodeBytes32String("NCAP-OK"), 0, quote, { value: amount }
      );
      // Below the quote: reverts.
      await expect(
        protocol.connect(sender)[NATIVE4](
          recipient.address, ethers.encodeBytes32String("NCAP-LOW"), 0, quote - 1n, { value: amount }
        )
      ).to.be.revertedWithCustomError(protocol, "FeeExceedsMax");
    });
  });

  // ================================================================
  // PAUSE SAFETY (funds never trapped)
  // ================================================================

  describe("Pause Safety", function () {
    it("blocks new sends but still allows claim when paused", async function () {
      const { protocol, usdc, owner, sender, recipient } = await loadFixture(deployFixture);
      const txCode = ethers.encodeBytes32String("PAUSE-CLAIM");
      const amount = ethers.parseUnits("5000", 6);
      const settle = (await time.latest()) + 86400;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, amount, txCode, settle);

      await time.increase(2 * 86400);
      await protocol.connect(owner).pause();

      // New inflows are blocked...
      await expect(
        protocol.connect(sender).send(
          await usdc.getAddress(), recipient.address, amount,
          ethers.encodeBytes32String("PAUSED-SEND"), 0
        )
      ).to.be.revertedWithCustomError(protocol, "EnforcedPause");

      // ...but the recipient can still claim locked funds.
      await expect(protocol.connect(recipient).claim(sender.address, txCode))
        .to.emit(protocol, "TransferClaimed");
      expect(await usdc.balanceOf(recipient.address)).to.equal(amount);
    });

    it("still allows rejectTransfer (refund) when paused", async function () {
      const { protocol, usdc, owner, sender, recipient } = await loadFixture(deployFixture);
      const txCode = ethers.encodeBytes32String("PAUSE-REJECT");
      const amount = ethers.parseUnits("5000", 6);
      const settle = (await time.latest()) + 86400;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, amount, txCode, settle);

      await protocol.connect(owner).pause();
      await expect(protocol.connect(recipient).rejectTransfer(sender.address, txCode))
        .to.emit(protocol, "TransferRejected");
    });
  });

  // ================================================================
  // FEE-ON-TRANSFER TOKEN SAFETY
  // ================================================================

  describe("Fee-on-Transfer Token Safety", function () {
    async function withFotToken() {
      const f = await loadFixture(deployFixture);
      const FoT = await ethers.getContractFactory("MockFeeOnTransferERC20");
      const fot = await FoT.deploy(100); // 1% fee on transfer
      await fot.waitForDeployment();
      await f.protocol.connect(f.owner).setTokenSupport(await fot.getAddress(), true);
      const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
      const feed = await MockAgg.deploy(8, 1_00000000); // $1
      await feed.waitForDeployment();
      await f.protocol.connect(f.owner).setPriceFeed(await fot.getAddress(), await feed.getAddress(), 86400);
      await fot.mint(f.sender.address, ethers.parseEther("10000"));
      await fot.connect(f.sender).approve(await f.protocol.getAddress(), ethers.MaxUint256);
      return { ...f, fot };
    }

    it("credits actual received amount and stays solvent on a scheduled transfer", async function () {
      const { protocol, fot, sender, recipient } = await withFotToken();
      const pAddr = await protocol.getAddress();
      const amount = ethers.parseEther("1000"); // $1,000 -> free tier, no $VEK fee
      const txCode = ethers.encodeBytes32String("FOT-SCHED");
      const settle = (await time.latest()) + 86400;

      await protocol.connect(sender).send(await fot.getAddress(), recipient.address, amount, txCode, settle);

      // 1% skimmed on the pull -> owed/stored amount is the actual received (990), and the
      // contract holds exactly that (would be insolvent if it credited the full 1000).
      const received = amount - (amount * 100n) / 10000n; // 990
      const t = await protocol.getTransfer(sender.address, recipient.address, txCode);
      expect(t.amount).to.equal(received);
      expect(await fot.balanceOf(pAddr)).to.equal(received);

      // Claim succeeds and drains the contract to zero (solvent).
      await time.increase(2 * 86400);
      await expect(protocol.connect(recipient).claim(sender.address, txCode)).to.not.be.reverted;
      expect(await fot.balanceOf(pAddr)).to.equal(0n);
    });

    it("delivers the actual received amount on an instant transfer", async function () {
      const { protocol, fot, sender, recipient } = await withFotToken();
      const amount = ethers.parseEther("1000");
      const txCode = ethers.encodeBytes32String("FOT-INSTANT");
      await protocol.connect(sender).send(await fot.getAddress(), recipient.address, amount, txCode, 0);
      // Contract never keeps a residue; it forwarded exactly what it received.
      expect(await fot.balanceOf(await protocol.getAddress())).to.equal(0n);
    });
  });

  // ================================================================
  // RECIPIENT REJECTION
  // ================================================================

  describe("Recipient Rejection", function () {
    async function scheduled(protocol, usdc, sender, recipient, code, days = 7) {
      const amount = ethers.parseUnits("5000", 6); // $5k -> free tier, net == amount
      const txCode = ethers.encodeBytes32String(code);
      const settle = (await time.latest()) + days * 86400;
      await protocol.connect(sender).send(await usdc.getAddress(), recipient.address, amount, txCode, settle);
      return txCode;
    }

    it("lets the recipient reject a pending transfer, refunding the sender", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = await scheduled(protocol, usdc, sender, recipient, "REJ-1");
      const t = await protocol.getTransfer(sender.address, recipient.address, txCode);
      const senderAfterSend = await usdc.balanceOf(sender.address);
      const protoBefore = await usdc.balanceOf(await protocol.getAddress());

      await expect(protocol.connect(recipient).rejectTransfer(sender.address, txCode))
        .to.emit(protocol, "TransferRejected");

      // Sender refunded the locked net amount; protocol balance drops by the same.
      expect((await usdc.balanceOf(sender.address)) - senderAfterSend).to.equal(t.amount);
      expect(protoBefore - (await usdc.balanceOf(await protocol.getAddress()))).to.equal(t.amount);

      const after = await protocol.getTransfer(sender.address, recipient.address, txCode);
      expect(after.cancelled).to.equal(true);
      expect(await protocol.isClaimable(sender.address, recipient.address, txCode)).to.equal(false);
    });

    it("does NOT let the sender cancel their own transfer", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = await scheduled(protocol, usdc, sender, recipient, "REJ-2");
      // Sender cannot form the recipient's key, so no such transfer exists for them.
      await expect(
        protocol.connect(sender).rejectTransfer(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "TransferNotFound");
    });

    it("does NOT let a third party reject", async function () {
      const { protocol, usdc, sender, recipient, other } = await loadFixture(deployFixture);
      const txCode = await scheduled(protocol, usdc, sender, recipient, "REJ-3");
      await expect(
        protocol.connect(other).rejectTransfer(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "TransferNotFound");
    });

    it("blocks claiming after a rejection", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = await scheduled(protocol, usdc, sender, recipient, "REJ-4", 1);
      await protocol.connect(recipient).rejectTransfer(sender.address, txCode);
      await time.increase(2 * 86400);
      await expect(
        protocol.connect(recipient).claim(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "AlreadyCancelled");
    });

    it("blocks rejecting after a claim", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = await scheduled(protocol, usdc, sender, recipient, "REJ-5", 1);
      await time.increase(2 * 86400);
      await protocol.connect(recipient).claim(sender.address, txCode);
      await expect(
        protocol.connect(recipient).rejectTransfer(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "AlreadyClaimed");
    });

    it("cannot be rejected twice", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = await scheduled(protocol, usdc, sender, recipient, "REJ-6");
      await protocol.connect(recipient).rejectTransfer(sender.address, txCode);
      await expect(
        protocol.connect(recipient).rejectTransfer(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "AlreadyCancelled");
    });

    it("cannot reject an instant transfer (no locked record)", async function () {
      const { protocol, usdc, sender, recipient } = await loadFixture(deployFixture);
      const txCode = ethers.encodeBytes32String("REJ-INST");
      await protocol.connect(sender).send(
        await usdc.getAddress(), recipient.address, ethers.parseUnits("100", 6), txCode, 0
      );
      await expect(
        protocol.connect(recipient).rejectTransfer(sender.address, txCode)
      ).to.be.revertedWithCustomError(protocol, "TransferNotFound");
    });

    it("refunds native ETH to the sender on rejection", async function () {
      const { protocol, sender, recipient } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1"); // $2,000 -> free tier, net == amount
      const txCode = ethers.encodeBytes32String("REJ-ETH");
      const settle = (await time.latest()) + 3 * 86400;
      await protocol.connect(sender)["sendNative(address,bytes32,uint256)"](recipient.address, txCode, settle, { value: amount });

      const t = await protocol.getTransfer(sender.address, recipient.address, txCode);
      const before = await ethers.provider.getBalance(sender.address);
      // Recipient pays the gas, so the sender's balance change is purely the refund.
      await protocol.connect(recipient).rejectTransfer(sender.address, txCode);
      expect((await ethers.provider.getBalance(sender.address)) - before).to.equal(t.amount);
    });
  });
});
