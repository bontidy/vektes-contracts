// Public Sepolia demo deploy for VektesProtocolV2.
//   - deploys the protocol (treasury = deployer, since there's no Safe on testnet),
//   - deploys two OPEN-MINT mock stablecoins (tUSDC / tUSDT, 6 decimals) as a self-serve faucet,
//   - wires native ETH + both mocks to the real Sepolia Chainlink feeds (very generous staleness),
//   - launches fee-free (every tier 0 bps).
//
// Usage:  npx hardhat run scripts/deploy-sepolia-demo.js --network sepolia
//
// NOT for mainnet — treasury is the deployer and the tokens are open-mint mocks.

const { ethers } = require("hardhat");
const { feedsForChain } = require("./chainlink-feeds");
const fs = require("fs");

async function main() {
  const [deployer] = await ethers.getSigners();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  if (chainId !== 11155111) throw new Error(`This script is Sepolia-only (11155111); got ${chainId}`);
  const feeds = feedsForChain(chainId);
  const STALE = 365 * 24 * 3600; // 1 year — never trip StalePrice on an idle testnet demo

  console.log("Deployer:", deployer.address);
  console.log("Balance :", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH\n");

  // 1) WETH for the native deliver-or-credit fallback (VEV-03). Use Sepolia's canonical WETH.
  const WETH = process.env.WETH_ADDRESS || "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";

  // 2) Protocol (treasury = deployer on testnet)
  const Protocol = await ethers.getContractFactory("VektesProtocolV2");
  const protocol = await Protocol.deploy(deployer.address, WETH);
  await protocol.waitForDeployment();
  const P = await protocol.getAddress();
  console.log("VektesProtocolV2 :", P, "\nWETH            :", WETH);

  // 2) Open-mint mock stablecoins (anyone can mint(you, amount) for test funds)
  const Mock = await ethers.getContractFactory("MockERC20");
  const usdc = await Mock.deploy("Vektes Test USDC", "tUSDC", 6); await usdc.waitForDeployment();
  const usdt = await Mock.deploy("Vektes Test USDT", "tUSDT", 6); await usdt.waitForDeployment();
  const USDC = await usdc.getAddress(), USDT = await usdt.getAddress();
  console.log("tUSDC (6dec)     :", USDC);
  console.log("tUSDT (6dec)     :", USDT);
  await (await usdc.mint(deployer.address, ethers.parseUnits("1000000", 6))).wait();
  await (await usdt.mint(deployer.address, ethers.parseUnits("1000000", 6))).wait();

  // 3) Price feeds — native ETH + both mocks -> real Sepolia Chainlink aggregators
  await (await protocol.setPriceFeed(ethers.ZeroAddress, feeds.ethUsd, STALE)).wait();
  for (const t of [USDC, USDT]) {
    await (await protocol.setTokenSupport(t, true)).wait();
    await (await protocol.setPriceFeed(t, feeds.tokens.USDC, STALE)).wait();
  }
  console.log("Feeds wired      : ETH/USD", feeds.ethUsd, "| stables ->", feeds.tokens.USDC, `(stale>${STALE}s)`);

  // 4) Fee-free launch — zero every tier
  for (let i = 0; ; i++) {
    let tier; try { tier = await protocol.feeTiers(i); } catch { break; }
    if (tier.feeBps !== 0n) await (await protocol.updateFeeTier(i, tier.threshold, 0)).wait();
  }
  console.log("Fee tiers        : all 0 bps (fee-free)\n");

  const out = {
    network: "sepolia", chainId, deployer: deployer.address,
    contracts: { VektesProtocolV2: P, tUSDC: USDC, tUSDT: USDT },
    feeds: { ethUsd: feeds.ethUsd, stableUsd: feeds.tokens.USDC, staleThreshold: STALE },
    note: "Testnet demo. Mock tokens have OPEN mint — call mint(yourAddress, amount) for test funds.",
  };
  fs.writeFileSync("deployment-sepolia.json", JSON.stringify(out, null, 2));
  console.log("Saved deployment-sepolia.json");
  console.log("\nVerify:");
  console.log(`  npx hardhat verify --network sepolia ${P} ${deployer.address} ${WETH}`);
  console.log(`  npx hardhat verify --network sepolia ${USDC} "Vektes Test USDC" tUSDC 6`);
  console.log(`  npx hardhat verify --network sepolia ${USDT} "Vektes Test USDT" tUSDT 6`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
