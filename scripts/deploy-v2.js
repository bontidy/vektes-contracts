// Deploy VektesProtocolV2 — the settlement contract ONLY.
//
// v2 reuses the existing $VEK token, vesting, Uniswap pool, liquidity locks and the 2-of-3 Safe
// unchanged — nothing about the token or holders changes. This script deploys the new Protocol,
// configures assets/feeds, flags $VEK fee-exempt (§7), and (by default) launches fee-free.
//
// It intentionally does NOT transfer ownership — run scripts/transfer-ownership-v2.js afterward, then
// have the Safe accept (verify with verify-accept-v2.js). Keeps the risky handoff a separate,
// reviewed step.
//
// Env:
//   TREASURY_ADDRESS   (required) — fee-sweep destination + eventual owner (the 2-of-3 Safe on mainnet)
//   WETH_ADDRESS       (optional) — canonical WETH for the native deliver-or-credit fallback (VEV-03).
//                                   Defaults to MAINNET WETH 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 —
//                                   always set it explicitly on any other chain.
//   VEK_TOKEN          (optional) — $VEK address to flag fee-exempt so VEK-to-VEK is free
//                                   (mainnet: 0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215)
//   SUPPORT_STABLES=1  (optional) — whitelist USDC/USDT + wire their Chainlink USD feeds
//   FREE_LAUNCH=1      (default recommended) — zero every fee tier (no $VEK oracle needed on hot path)
//
// Usage: npx hardhat run scripts/deploy-v2.js --network <sepolia|mainnet>

const { ethers } = require("hardhat");
const { feedsForChain } = require("./chainlink-feeds");

async function main() {
  const [deployer] = await ethers.getSigners();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  console.log("Deploying VektesProtocolV2 with:", deployer.address, "chainId", chainId);
  console.log("Balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH");

  const treasuryAddr = process.env.TREASURY_ADDRESS;
  if (!treasuryAddr || !ethers.isAddress(treasuryAddr)) {
    throw new Error("Set TREASURY_ADDRESS to the fee-sweep/owner address (the 2-of-3 Safe on mainnet).");
  }

  // Canonical WETH for the native deliver-or-credit fallback (VEV-03). Defaults to mainnet WETH.
  const wethAddr = process.env.WETH_ADDRESS || "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  if (!ethers.isAddress(wethAddr)) throw new Error("WETH_ADDRESS is not a valid address.");

  // ── Deploy the Protocol ──────────────────────────────────────────────
  const Protocol = await ethers.getContractFactory("VektesProtocolV2");
  const protocol = await Protocol.deploy(treasuryAddr, wethAddr);
  await protocol.waitForDeployment();
  const protocolAddress = await protocol.getAddress();
  console.log("\nVektesProtocolV2 deployed to:", protocolAddress);

  const feeds = feedsForChain(chainId);

  // ── Native ETH/USD feed ──────────────────────────────────────────────
  const nativeFeed = feeds && feeds.ethUsd;
  if (nativeFeed) {
    // 7200s = 2x the ETH/USD feed's 3600s heartbeat — a buffer so a late heartbeat doesn't trip StalePrice.
    await (await protocol.setPriceFeed(ethers.ZeroAddress, nativeFeed, 7200)).wait();
    console.log(`Native ETH/USD feed set: ${nativeFeed} (${feeds.name})`);
  } else {
    console.log("No known ETH/USD feed for this network — set it manually to enable sendNative.");
  }

  // ── Stablecoins (USDC/USDT) ──────────────────────────────────────────
  if (process.env.SUPPORT_STABLES === "1" && feeds && feeds.stables) {
    for (const s of feeds.stables) {
      await (await protocol.setTokenSupport(s.token, true)).wait();
      await (await protocol.setPriceFeed(s.token, s.feed, s.heartbeat)).wait();
      console.log(`Supported ${s.symbol}: ${s.token} (feed ${s.feed}, stale>${s.heartbeat}s)`);
    }
  } else {
    console.log("NOTE: set SUPPORT_STABLES=1 to auto-whitelist USDC/USDT with their feeds.");
  }

  // ── §7 $VEK as a fee-exempt utility asset (free VEK-to-VEK, NO price feed needed) ──
  if (process.env.VEK_TOKEN && ethers.isAddress(process.env.VEK_TOKEN)) {
    await (await protocol.setTokenSupport(process.env.VEK_TOKEN, true)).wait();
    await (await protocol.setFeeExempt(process.env.VEK_TOKEN, true)).wait();
    console.log(`$VEK fee-exempt (free VEK-to-VEK): ${process.env.VEK_TOKEN}`);
  } else {
    console.log("NOTE: set VEK_TOKEN to enable free $VEK-to-$VEK (setTokenSupport + setFeeExempt).");
  }

  // ── FREE_LAUNCH: zero every fee tier (fees + buy-and-burn stay dormant until activated) ──
  if (process.env.FREE_LAUNCH === "1") {
    for (let i = 0; ; i++) {
      let tier;
      try { tier = await protocol.feeTiers(i); } catch { break; }
      if (tier.feeBps !== 0n) {
        await (await protocol.updateFeeTier(i, tier.threshold, 0)).wait();
        console.log(`FREE_LAUNCH: fee tier ${i} set to 0 bps`);
      }
    }
    console.log("FREE_LAUNCH: all fee tiers are 0% — in-kind fees + buy-and-burn are dormant until re-enabled.");
  } else {
    console.log("NOTE: default tiers are 5/10/20 (0.005/0.01/0.02%). Set FREE_LAUNCH=1 to launch fee-free.");
  }

  console.log("\n" + "=".repeat(60));
  console.log("VEKTES PROTOCOL v2 - DEPLOYMENT COMPLETE");
  console.log("=".repeat(60));
  console.log("  ProtocolV2: " + protocolAddress);
  console.log("  Treasury:   " + treasuryAddr);
  console.log("  WETH:       " + wethAddr);
  console.log("  Owner:      " + deployer.address + "  (transfer to the Safe next)");
  console.log("=".repeat(60));
  console.log(`Next: 1) npm run verify -- --network <net> ${protocolAddress} ${treasuryAddr} ${wethAddr}`);
  console.log("      2) node scripts/transfer-ownership-v2.js   3) Safe accepts ownership → node scripts/verify-accept-v2.js");
  console.log("      4) repoint Alaru appsettings Ethereum:VektesProtocol + dApp PROTOCOL to the v2 address");

  const fs = require("fs");
  fs.writeFileSync("deployment-v2.json", JSON.stringify({
    network: (await ethers.provider.getNetwork()).name,
    chainId,
    deployer: deployer.address,
    contracts: { VektesProtocolV2: protocolAddress },
    config: {
      treasury: treasuryAddr,
      weth: wethAddr,
      constructorArgs: [treasuryAddr, wethAddr],
      nativeEthFeed: nativeFeed || null,
      vekToken: process.env.VEK_TOKEN || null,
      freeLaunch: process.env.FREE_LAUNCH === "1",
      supportStables: process.env.SUPPORT_STABLES === "1",
    },
    timestamp: new Date().toISOString(),
  }, null, 2));
  console.log("\nSaved deployment-v2.json");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
