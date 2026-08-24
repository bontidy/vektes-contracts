const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("Ownership transfer (2-step multisig handoff)", function () {
  async function fixture() {
    const [owner, multisig, other] = await ethers.getSigners();

    const Token = await ethers.getContractFactory("VektesToken");
    const token = await Token.deploy(
      owner.address, owner.address, owner.address, owner.address, owner.address, owner.address
    );
    await token.waitForDeployment();

    const Vesting = await ethers.getContractFactory("VektesVesting");
    const vesting = await Vesting.deploy(await token.getAddress());
    await vesting.waitForDeployment();

    const Protocol = await ethers.getContractFactory("VektesProtocol");
    const protocol = await Protocol.deploy(owner.address);
    await protocol.waitForDeployment();

    return { token, vesting, protocol, owner, multisig, other };
  }

  it("protocol: control transfers only after the new owner accepts", async function () {
    const { protocol, owner, multisig } = await loadFixture(fixture);

    await protocol.connect(owner).transferOwnership(multisig.address);
    // Pending, not yet owner: old owner still controls; new owner cannot act.
    expect(await protocol.owner()).to.equal(owner.address);
    expect(await protocol.pendingOwner()).to.equal(multisig.address);
    await expect(protocol.connect(multisig).setBurnPercentage(60))
      .to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    await expect(protocol.connect(owner).setBurnPercentage(55)).to.not.be.reverted;

    // Accept -> ownership moves to the multisig.
    await protocol.connect(multisig).acceptOwnership();
    expect(await protocol.owner()).to.equal(multisig.address);
    await expect(protocol.connect(multisig).setBurnPercentage(60)).to.not.be.reverted;
    await expect(protocol.connect(owner).setBurnPercentage(70))
      .to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
  });

  it("vesting: new owner can createSchedule only after accepting", async function () {
    const { token, vesting, owner, multisig } = await loadFixture(fixture);
    await vesting.connect(owner).transferOwnership(multisig.address);
    await vesting.connect(multisig).acceptOwnership();
    expect(await vesting.owner()).to.equal(multisig.address);

    const amt = ethers.parseEther("1000");
    await token.connect(owner).transfer(multisig.address, amt);
    await token.connect(multisig).approve(await vesting.getAddress(), ethers.MaxUint256);
    const start = await time.latest();

    await expect(
      vesting.connect(multisig).createSchedule(multisig.address, amt, start, 0, 365 * 24 * 3600, 0, false)
    ).to.not.be.reverted;
    await expect(
      vesting.connect(owner).createSchedule(owner.address, amt, start, 0, 365 * 24 * 3600, 0, false)
    ).to.be.revertedWithCustomError(vesting, "OwnableUnauthorizedAccount");
  });

  it("token: ownership moves only after accept (owner is inert)", async function () {
    const { token, owner, multisig } = await loadFixture(fixture);
    await token.connect(owner).transferOwnership(multisig.address);
    expect(await token.owner()).to.equal(owner.address); // still old until accept
    await token.connect(multisig).acceptOwnership();
    expect(await token.owner()).to.equal(multisig.address);
  });

  it("only the pending owner can accept", async function () {
    const { protocol, owner, multisig, other } = await loadFixture(fixture);
    await protocol.connect(owner).transferOwnership(multisig.address);
    await expect(protocol.connect(other).acceptOwnership())
      .to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
    await expect(protocol.connect(multisig).acceptOwnership()).to.not.be.reverted;
  });

  it("only the current owner can start a transfer", async function () {
    const { protocol, other, multisig } = await loadFixture(fixture);
    await expect(protocol.connect(other).transferOwnership(multisig.address))
      .to.be.revertedWithCustomError(protocol, "OwnableUnauthorizedAccount");
  });
});
