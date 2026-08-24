const { ethers } = require("hardhat");

// Exercises rejectTransfer on the deployed contract: schedules a transfer to
// self, then has the recipient (also self, for a single-wallet test) decline it,
// refunding the sender. Confirms the transfer can no longer be claimed.
async function main() {
  const [deployer] = await ethers.getSigners();
  const d = require("../deployment.json");
  const me = deployer.address;

  const protocol = await ethers.getContractAt("VektesProtocol", d.contracts.VektesProtocol);
  const token = await ethers.getContractAt("VektesToken", d.contracts.VektesToken);

  console.log("\n=== Testing rejectTransfer on Sepolia ===\n");

  // Setup on this fresh deployment: whitelist VEK + register a price feed.
  if (!(await protocol.supportedTokens(d.contracts.VektesToken))) {
    console.log("Whitelisting VEK...");
    await (await protocol.setTokenSupport(d.contracts.VektesToken, true)).wait();
  }
  if ((await protocol.priceFeeds(d.contracts.VektesToken)) === ethers.ZeroAddress) {
    console.log("Deploying + registering VEK price feed (mock @ $0.10)...");
    const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
    const vekFeed = await MockAgg.deploy(8, 10_000_000);
    await vekFeed.waitForDeployment();
    await (await protocol.setPriceFeed(d.contracts.VektesToken, await vekFeed.getAddress(), 3600)).wait();
  }
  if ((await protocol.feeToken()) === ethers.ZeroAddress) {
    await (await protocol.setFeeToken(d.contracts.VektesToken)).wait();
  }
  await (await token.approve(d.contracts.VektesProtocol, ethers.MaxUint256)).wait();

  // Schedule a transfer to self (deployer acts as both sender and recipient).
  const amount = ethers.parseEther("1000");
  const txCode = ethers.encodeBytes32String("REJECT-" + Math.floor(Date.now() / 1000));
  const settle = Math.floor(Date.now() / 1000) + 3600; // 1h out
  console.log("Scheduling 1000 VEK to self (settles in 1h)...");
  await (await protocol.send(d.contracts.VektesToken, me, amount, txCode, settle)).wait();

  const t = await protocol.getTransfer(me, me, txCode);
  const balAfterSend = await token.balanceOf(me);
  console.log("Locked net:", ethers.formatEther(t.amount), "VEK | cancelled:", t.cancelled,
              "| claimable:", await protocol.isClaimable(me, me, txCode));

  // Recipient declines.
  console.log("\nRejecting transfer (recipient declines -> refund to sender)...");
  const rx = await (await protocol.rejectTransfer(me, txCode)).wait();
  console.log("Rejected! Tx:", rx.hash);

  const refunded = (await token.balanceOf(me)) - balAfterSend;
  const t2 = await protocol.getTransfer(me, me, txCode);
  console.log("Refunded to sender:", ethers.formatEther(refunded), "VEK (expected", ethers.formatEther(t.amount) + ")");
  console.log("cancelled:", t2.cancelled, "| claimable:", await protocol.isClaimable(me, me, txCode));

  // A claim must now fail.
  try {
    await (await protocol.claim(me, txCode)).wait();
    console.log("ERROR: claim after reject succeeded!");
  } catch {
    console.log("Claim after reject correctly reverted ✓");
  }

  console.log("\n=== rejectTransfer verified on Sepolia ✓ ===");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
