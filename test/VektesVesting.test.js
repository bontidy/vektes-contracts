const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("VektesVesting", function () {
  async function deployFixture() {
    const [owner, beneficiary, other] = await ethers.getSigners();

    // Deploy token (all to owner for testing)
    const VektesToken = await ethers.getContractFactory("VektesToken");
    const token = await VektesToken.deploy(
      owner.address, owner.address, owner.address,
      owner.address, owner.address, owner.address
    );
    await token.waitForDeployment();

    // Deploy vesting
    const VektesVesting = await ethers.getContractFactory("VektesVesting");
    const vesting = await VektesVesting.deploy(await token.getAddress());
    await vesting.waitForDeployment();

    // Approve vesting contract to pull tokens
    await token.connect(owner).approve(await vesting.getAddress(), ethers.MaxUint256);

    return { token, vesting, owner, beneficiary, other };
  }

  describe("Vesting Schedule Creation", function () {
    it("Should create a vesting schedule", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("150000000");
      const startTime = await time.latest();
      const cliffDuration = 365 * 24 * 60 * 60; // 1 year
      const vestingDuration = 4 * 365 * 24 * 60 * 60; // 4 years

      await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        cliffDuration, vestingDuration, 0, true
      );

      expect(await vesting.getScheduleCount()).to.equal(1);
    });

    it("Should reject zero beneficiary", async function () {
      const { vesting } = await loadFixture(deployFixture);
      const startTime = await time.latest();

      await expect(
        vesting.createSchedule(
          ethers.ZeroAddress, ethers.parseEther("1000"), startTime,
          0, 365 * 24 * 60 * 60, 0, false
        )
      ).to.be.revertedWith("Zero beneficiary");
    });

    it("Should reject zero amount", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const startTime = await time.latest();

      await expect(
        vesting.createSchedule(
          beneficiary.address, 0, startTime,
          0, 365 * 24 * 60 * 60, 0, false
        )
      ).to.be.revertedWith("Zero amount");
    });
  });

  describe("Cliff Behavior", function () {
    it("Should not release before cliff", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();
      const cliffDuration = 365 * 24 * 60 * 60;
      const vestingDuration = 4 * 365 * 24 * 60 * 60;

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        cliffDuration, vestingDuration, 0, true
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      // 6 months in - before cliff
      await time.increase(180 * 24 * 60 * 60);

      const releasable = await vesting.getReleasable(scheduleId);
      expect(releasable).to.equal(0);
    });

    it("Should release linearly after cliff", async function () {
      const { vesting, token, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();
      const cliffDuration = 365 * 24 * 60 * 60;
      const vestingDuration = 4 * 365 * 24 * 60 * 60;

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        cliffDuration, vestingDuration, 0, true
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      // Move to 2.5 years
      await time.increase(Math.floor(2.5 * 365 * 24 * 60 * 60));

      const vested = await vesting.getVested(scheduleId);
      const expectedVested = amount / 2n;
      
      // Allow 1% tolerance
      expect(vested).to.be.closeTo(expectedVested, amount / 100n);
    });

    it("Should be fully vested after duration", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();
      const vestingDuration = 4 * 365 * 24 * 60 * 60;

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        365 * 24 * 60 * 60, vestingDuration, 0, true
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      // Move past full vesting
      await time.increase(5 * 365 * 24 * 60 * 60);

      const vested = await vesting.getVested(scheduleId);
      expect(vested).to.equal(amount);
    });
  });

  describe("Initial Release (TGE)", function () {
    it("Should release initial percentage immediately", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();
      const initialRelease = 10; // 10%

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        0, 4 * 365 * 24 * 60 * 60, initialRelease, false
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      // With cliffDuration = 0, linear vesting starts immediately, so a tiny
      // sliver beyond the 10% TGE accrues in the block(s) since startTime.
      const releasable = await vesting.getReleasable(scheduleId);
      expect(releasable).to.be.closeTo(amount / 10n, ethers.parseEther("1"));
    });

    it("Should release initial + cliff correctly", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();
      const initialRelease = 25; // 25% at TGE

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        365 * 24 * 60 * 60, 4 * 365 * 24 * 60 * 60, initialRelease, false
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      // Before cliff: only initial release available
      const releasable = await vesting.getReleasable(scheduleId);
      expect(releasable).to.equal(amount / 4n); // 25%
    });
  });

  describe("Revocation", function () {
    it("Should allow owner to revoke revocable schedules", async function () {
      const { vesting, token, owner, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        365 * 24 * 60 * 60, 4 * 365 * 24 * 60 * 60, 0, true
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      // Move past cliff
      await time.increase(2 * 365 * 24 * 60 * 60);

      const ownerBalBefore = await token.balanceOf(owner.address);
      await vesting.connect(owner).revoke(scheduleId);
      const ownerBalAfter = await token.balanceOf(owner.address);

      // Owner gets unvested tokens back
      expect(ownerBalAfter).to.be.greaterThan(ownerBalBefore);
    });

    it("Should reject revoking non-revocable schedules", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        0, 4 * 365 * 24 * 60 * 60, 0, false // not revocable
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      await expect(
        vesting.revoke(scheduleId)
      ).to.be.revertedWith("Not revocable");
    });

    it("Should reject non-owner revocation", async function () {
      const { vesting, beneficiary, other } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        0, 4 * 365 * 24 * 60 * 60, 0, true
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      await expect(
        vesting.connect(other).revoke(scheduleId)
      ).to.be.revertedWithCustomError(vesting, "OwnableUnauthorizedAccount");
    });
  });

  describe("Token Release", function () {
    it("Should transfer tokens on release", async function () {
      const { vesting, token, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        0, 4 * 365 * 24 * 60 * 60, 10, false // 10% TGE
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      await vesting.release(scheduleId);

      // ~10% TGE plus a tiny linear sliver (cliffDuration = 0 → vesting starts at startTime)
      const balance = await token.balanceOf(beneficiary.address);
      expect(balance).to.be.closeTo(amount / 10n, ethers.parseEther("1")); // ~10% released
    });

    it("Should revert if nothing to release", async function () {
      const { vesting, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000000");
      const startTime = await time.latest();

      const tx = await vesting.createSchedule(
        beneficiary.address, amount, startTime,
        365 * 24 * 60 * 60, 4 * 365 * 24 * 60 * 60, 0, false
      );
      const receipt = await tx.wait();
      const event = receipt.logs.find(l => l.fragment && l.fragment.name === "VestingScheduleCreated");
      const scheduleId = event.args[0];

      // Before cliff - nothing to release
      await expect(
        vesting.release(scheduleId)
      ).to.be.revertedWith("Nothing to release");
    });
  });

  describe("CertiK remediation (VEK-03, VEK-06)", function () {
    it("VEK-06: rejects a schedule where vestingDuration <= cliffDuration", async function () {
      const { vesting, owner, beneficiary } = await loadFixture(deployFixture);
      const start = await time.latest();
      const yr = 365 * 24 * 3600;
      // cliff == vesting
      await expect(
        vesting.connect(owner).createSchedule(beneficiary.address, ethers.parseEther("1000"), start, yr, yr, 0, false)
      ).to.be.revertedWith("Vesting must exceed cliff");
      // cliff > vesting
      await expect(
        vesting.connect(owner).createSchedule(beneficiary.address, ethers.parseEther("1000"), start, 2 * yr, yr, 0, false)
      ).to.be.revertedWith("Vesting must exceed cliff");
    });

    it("VEK-03: two same-block grants (same beneficiary+amount) both persist with distinct ids", async function () {
      const { vesting, token, owner, beneficiary } = await loadFixture(deployFixture);
      const amount = ethers.parseEther("1000");
      const start = await time.latest();
      const yr = 365 * 24 * 3600;

      // Force both createSchedule calls into the SAME block (same timestamp).
      await ethers.provider.send("evm_setAutomine", [false]);
      const tx1 = await vesting.connect(owner).createSchedule(beneficiary.address, amount, start, 0, yr, 0, false);
      const tx2 = await vesting.connect(owner).createSchedule(beneficiary.address, amount, start, 0, yr, 0, false);
      await ethers.provider.send("evm_mine", []);
      await ethers.provider.send("evm_setAutomine", [true]);
      const r1 = await tx1.wait();
      const r2 = await tx2.wait();

      // Both succeeded in the same block with DISTINCT ids (no silent overwrite).
      const id1 = r1.logs.find((l) => l.fragment && l.fragment.name === "VestingScheduleCreated").args[0];
      const id2 = r2.logs.find((l) => l.fragment && l.fragment.name === "VestingScheduleCreated").args[0];
      expect(id1).to.not.equal(id2);
      expect(await vesting.getScheduleCount()).to.equal(2);

      // Both allocations are fully accounted: contract holds 2,000 and each vests independently.
      expect(await token.balanceOf(await vesting.getAddress())).to.equal(amount * 2n);
      await time.increase(2 * yr);
      expect(await vesting.getVested(id1)).to.equal(amount);
      expect(await vesting.getVested(id2)).to.equal(amount);
    });
  });
});
