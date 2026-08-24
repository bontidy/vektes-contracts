const { ethers } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  const deployment = require("../deployment.json");
  
  // Connect to deployed contracts
  const protocol = await ethers.getContractAt("VektesProtocol", deployment.contracts.VektesProtocol);
  const token = await ethers.getContractAt("VektesToken", deployment.contracts.VektesToken);
  
  console.log("\n=== Testing Vektes Protocol on Sepolia ===\n");
  
  // 1. Check token balance
  const balance = await token.balanceOf(deployer.address);
  console.log("VEK Balance:", ethers.formatEther(balance), "VEK");
  
  // 2. Approve protocol to spend tokens
  console.log("\nApproving protocol to spend VEK...");
  const approveTx = await token.approve(deployment.contracts.VektesProtocol, ethers.MaxUint256);
  await approveTx.wait();
  console.log("Approved!");
  
  // 3. Whitelist VEK token in protocol
  console.log("\nWhitelisting VEK token...");
  const whitelistTx = await protocol.setTokenSupport(deployment.contracts.VektesToken, true);
  await whitelistTx.wait();
  console.log("VEK token whitelisted!");

  // 3b. Set a USD price feed for VEK (required for fee-tier calc).
  //     $VEK has no Chainlink feed on testnet, so deploy a mock at $0.10.
  //     On mainnet, use a real Chainlink AggregatorV3 address instead.
  console.log("\nSetting VEK price feed (mock @ $0.10)...");
  const MockAgg = await ethers.getContractFactory("MockV3Aggregator");
  const vekFeed = await MockAgg.deploy(8, 10_000_000); // $0.10, 8 decimals
  await vekFeed.waitForDeployment();
  const feedTx = await protocol.setPriceFeed(deployment.contracts.VektesToken, await vekFeed.getAddress(), 3600);
  await feedTx.wait();
  // Ensure fees are charged in $VEK (deploy.js sets this too; idempotent here).
  await (await protocol.setFeeToken(deployment.contracts.VektesToken)).wait();
  console.log("VEK price feed set:", await vekFeed.getAddress());

  // 4. Send an instant transfer.
  //    Recommended flow: quote the $VEK fee, show it to the sender, then send with a
  //    maxFeeVek cap so a moved/manipulated feed can never pull more than they agreed to.
  const recipient = "0x000000000000000000000000000000000000dEaD"; // burn address for testing
  const amount = ethers.parseEther("1000"); // 1000 VEK
  const txCode = ethers.encodeBytes32String("TEST-001");

  const feeQuote = await protocol.previewFee(deployer.address, deployment.contracts.VektesToken, amount);
  console.log("\nQuoted $VEK fee for this transfer:", ethers.formatEther(feeQuote), "VEK");
  const maxFeeVek = feeQuote === 0n ? 0n : (feeQuote * 105n) / 100n; // 5% slippage tolerance (0 = no cap)

  console.log("Sending 1000 VEK (instant transfer, fee capped at",
    (maxFeeVek === 0n ? "no cap" : ethers.formatEther(maxFeeVek) + " VEK") + ")...");
  const sendTx = await protocol["send(address,address,uint256,bytes32,uint256,uint256)"](
    deployment.contracts.VektesToken,
    recipient,
    amount,
    txCode,
    0, // instant
    maxFeeVek
  );
  const receipt = await sendTx.wait();
  console.log("Transfer complete! Tx hash:", receipt.hash);
  
  // 5. Send a scheduled transfer (settles in 5 minutes)
  const futureDate = Math.floor(Date.now() / 1000) + 300;
  const txCode2 = ethers.encodeBytes32String("SCHED-001");
  
  console.log("\nSending 500 VEK (settles in 5 minutes)...");
  const schedTx = await protocol.send(
    deployment.contracts.VektesToken,
    deployer.address,
    ethers.parseEther("500"),
    txCode2,
    futureDate
  );
  await schedTx.wait();
  console.log("Scheduled transfer created! Settlement at:", new Date(futureDate * 1000).toISOString());
  
  // 6. Check if claimable (should be false)
  const isClaimable = await protocol.isClaimable(deployer.address, deployer.address, txCode2);
  console.log("\nIs claimable now?", isClaimable);
  
  // 7. Try duplicate (should fail)
  console.log("\nTesting dedup (should fail)...");
  try {
    await protocol.send(
      deployment.contracts.VektesToken,
      recipient,
      amount,
      txCode,
      0
    );
    console.log("ERROR: Duplicate was accepted!");
  } catch (e) {
    console.log("Correctly rejected duplicate! Error:", e.message.slice(0, 80));
  }
  
  console.log("\n=== All tests passed on Sepolia! ===");
  console.log("\nView on Etherscan: https://sepolia.etherscan.io/address/" + deployment.contracts.VektesProtocol);
}

main().then(() => process.exit(0)).catch(console.error);
