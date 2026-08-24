const { ethers } = require("hardhat");
const { feedsForChain } = require("./chainlink-feeds");

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deploying contracts with:", deployer.address);
  console.log("Balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH");

  // Step 1: Deploy VEK Token
  console.log("\nDeploying VEK Token...");
  
  const communityAddr = process.env.COMMUNITY_ADDRESS || deployer.address;
  const treasuryAddr = process.env.TREASURY_ADDRESS || deployer.address;
  const teamAddr = process.env.TEAM_ADDRESS || deployer.address;
  const liquidityAddr = process.env.LIQUIDITY_ADDRESS || deployer.address;
  const earlySupportersAddr = process.env.EARLY_SUPPORTERS_ADDRESS || deployer.address;
  const advisorsAddr = process.env.ADVISORS_ADDRESS || deployer.address;

  const VektesToken = await ethers.getContractFactory("VektesToken");
  const token = await VektesToken.deploy(
    communityAddr,
    treasuryAddr,
    teamAddr,
    liquidityAddr,
    earlySupportersAddr,
    advisorsAddr
  );
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();
  console.log("VEK Token deployed to:", tokenAddress);

  // Step 2: Deploy Vesting Contract
  console.log("\nDeploying Vesting Contract...");
  
  const VektesVesting = await ethers.getContractFactory("VektesVesting");
  const vesting = await VektesVesting.deploy(tokenAddress);
  await vesting.waitForDeployment();
  const vestingAddress = await vesting.getAddress();
  console.log("Vesting deployed to:", vestingAddress);

  // Step 3: Deploy Vektes Protocol
  console.log("\nDeploying Vektes Protocol...");
  
  const VektesProtocol = await ethers.getContractFactory("VektesProtocol");
  const protocol = await VektesProtocol.deploy(treasuryAddr);
  await protocol.waitForDeployment();
  const protocolAddress = await protocol.getAddress();
  console.log("Vektes Protocol deployed to:", protocolAddress);

  // Step 4: Configure Protocol
  console.log("\nConfiguring protocol...");
  
  // Curated token mode: open support stays OFF by default. Whitelist each token
  // explicitly via protocol.setTokenSupport(tokenAddress, true) before use.
  // Open support would allow ANY ERC-20 (incl. fee-on-transfer / malicious
  // tokens) and is intentionally left disabled here.
  console.log("Curated token mode (open support disabled)");

  // Protocol fees are charged in $VEK (the token just deployed).
  await (await protocol.setFeeToken(tokenAddress)).wait();
  console.log("Fee token set to $VEK:", tokenAddress);
  // $VEK needs its own USD price feed before PAID-tier fees can be charged. Provide one
  // via the VEK_USD_FEED env var, else register it later with setPriceFeed(tokenAddress, feed, staleSecs).
  if (process.env.VEK_USD_FEED && ethers.isAddress(process.env.VEK_USD_FEED)) {
    await (await protocol.setPriceFeed(tokenAddress, process.env.VEK_USD_FEED, 3600)).wait();
    console.log("$VEK/USD feed set:", process.env.VEK_USD_FEED);
  } else {
    console.log("NOTE: register a $VEK/USD price feed before paid-tier transfers (setPriceFeed).");
  }

  // Wire the native ETH/USD price feed automatically on known networks.
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const feeds = feedsForChain(chainId);
  const nativeFeed = feeds && feeds.ethUsd;
  if (nativeFeed) {
    await (await protocol.setPriceFeed(ethers.ZeroAddress, nativeFeed, 3600)).wait();
    console.log(`Native ETH/USD feed set: ${nativeFeed} (${feeds.name})`);
  } else {
    console.log("No known ETH/USD feed for this network — set it manually to enable sendNative.");
  }

  // Optional SUPPORT_STABLES: whitelist USDC/USDT (and any other configured stables) and
  // wire their Chainlink USD feeds, so stablecoin transfers work at launch alongside ETH.
  if (process.env.SUPPORT_STABLES === "1" && feeds && feeds.stables) {
    for (const s of feeds.stables) {
      await (await protocol.setTokenSupport(s.token, true)).wait();
      await (await protocol.setPriceFeed(s.token, s.feed, s.heartbeat)).wait();
      console.log(`Supported ${s.symbol}: token ${s.token} (feed ${s.feed}, stale>${s.heartbeat}s)`);
    }
  } else if (feeds && feeds.stables) {
    console.log("NOTE: set SUPPORT_STABLES=1 to auto-whitelist USDC/USDT with their feeds.");
  }

  // Optional FREE_LAUNCH: zero every fee tier so ALL transfers are free regardless of
  // volume and NO $VEK price feed is required. Paid tiers (0.005/0.01/0.02%) can be
  // restored later by governance via updateFeeTier once a $VEK/USD oracle exists.
  if (process.env.FREE_LAUNCH === "1") {
    for (let i = 0; ; i++) {
      let tier;
      try { tier = await protocol.feeTiers(i); } catch { break; } // past the last tier
      if (tier.feeBps !== 0n) {
        await (await protocol.updateFeeTier(i, tier.threshold, 0)).wait();
        console.log(`FREE_LAUNCH: fee tier ${i} set to 0 bps`);
      }
    }
    console.log("FREE_LAUNCH: all fee tiers are 0% — no $VEK feed needed.");
  }

  // Each supported ERC-20 needs BOTH setTokenSupport(token, true) AND
  // setPriceFeed(token, chainlinkUsdFeed, staleThresholdSeconds). Known USD feeds for this network:
  if (feeds && feeds.tokens) {
    console.log("Known Chainlink USD feeds (wire to the matching token address):");
    for (const [sym, feed] of Object.entries(feeds.tokens)) {
      console.log(`  ${sym.padEnd(5)} -> ${feed}`);
    }
  }
  // Tip: for $VEK (no public feed), deploy contracts/mocks/MockV3Aggregator.sol
  // and register it (see scripts/test-send.js).

  // Summary
  console.log("\n" + "=".repeat(60));
  console.log("VEKTES PROTOCOL - DEPLOYMENT COMPLETE");
  console.log("=".repeat(60));
  console.log("  Token:    " + tokenAddress);
  console.log("  Vesting:  " + vestingAddress);
  console.log("  Protocol: " + protocolAddress);
  console.log("  Treasury: " + treasuryAddr);
  console.log("=".repeat(60));

  // Save deployment addresses
  const fs = require("fs");
  const deployment = {
    network: (await ethers.provider.getNetwork()).name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    deployer: deployer.address,
    contracts: {
      VektesToken: tokenAddress,
      VektesVesting: vestingAddress,
      VektesProtocol: protocolAddress,
    },
    config: {
      treasury: treasuryAddr,
      nativeEthFeed: nativeFeed || null,
    },
    timestamp: new Date().toISOString(),
  };

  fs.writeFileSync(
    "deployment.json",
    JSON.stringify(deployment, null, 2)
  );
  console.log("\nDeployment addresses saved to deployment.json");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
