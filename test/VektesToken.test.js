const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("VektesToken", function () {
  async function deployFixture() {
    const [owner, community, treasury, team, liquidity, early, advisors] = await ethers.getSigners();

    const VektesToken = await ethers.getContractFactory("VektesToken");
    const token = await VektesToken.deploy(
      community.address,
      treasury.address,
      team.address,
      liquidity.address,
      early.address,
      advisors.address
    );
    await token.waitForDeployment();

    return { token, owner, community, treasury, team, liquidity, early, advisors };
  }

  describe("Deployment", function () {
    it("Should have correct name and symbol", async function () {
      const { token } = await loadFixture(deployFixture);
      expect(await token.name()).to.equal("Vektes");
      expect(await token.symbol()).to.equal("VEK");
    });

    it("Should have total supply of 1 billion", async function () {
      const { token } = await loadFixture(deployFixture);
      const totalSupply = await token.totalSupply();
      expect(totalSupply).to.equal(ethers.parseEther("1000000000"));
    });

    it("Should distribute tokens correctly", async function () {
      const { token, community, treasury, team, liquidity, early, advisors } = await loadFixture(deployFixture);
      
      expect(await token.balanceOf(community.address)).to.equal(ethers.parseEther("400000000")); // 40%
      expect(await token.balanceOf(treasury.address)).to.equal(ethers.parseEther("250000000"));  // 25%
      expect(await token.balanceOf(team.address)).to.equal(ethers.parseEther("150000000"));      // 15%
      expect(await token.balanceOf(liquidity.address)).to.equal(ethers.parseEther("100000000")); // 10%
      expect(await token.balanceOf(early.address)).to.equal(ethers.parseEther("70000000"));      //  7%
      expect(await token.balanceOf(advisors.address)).to.equal(ethers.parseEther("30000000"));   //  3%
    });
  });

  describe("Fixed Supply", function () {
    it("Should not have a mint function", async function () {
      const { token } = await loadFixture(deployFixture);
      expect(token.mint).to.be.undefined;
    });

    it("Should allow burning (deflationary)", async function () {
      const { token, community } = await loadFixture(deployFixture);
      const burnAmount = ethers.parseEther("1000");
      
      await token.connect(community).burn(burnAmount);
      
      const totalSupply = await token.totalSupply();
      expect(totalSupply).to.equal(ethers.parseEther("1000000000") - burnAmount);
    });
  });

  describe("ERC20 Permit", function () {
    it("Should support EIP-2612 permit", async function () {
      const { token } = await loadFixture(deployFixture);
      const domain = await token.eip712Domain();
      expect(domain.name).to.equal("Vektes");
    });
  });

  describe("Rejects Zero Addresses", function () {
    it("Should reject zero community address", async function () {
      const [_, a, b, c, d, e] = await ethers.getSigners();
      const VektesToken = await ethers.getContractFactory("VektesToken");
      
      await expect(
        VektesToken.deploy(ethers.ZeroAddress, a.address, b.address, c.address, d.address, e.address)
      ).to.be.revertedWith("Zero community address");
    });
  });
});
