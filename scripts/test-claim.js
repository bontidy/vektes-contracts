const { ethers } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  const deployment = require("../deployment.json");
  
  const protocol = await ethers.getContractAt("VektesProtocol", deployment.contracts.VektesProtocol);
  const txCode = ethers.encodeBytes32String("SCHED-001");
  
  // Check if claimable
  const isClaimable = await protocol.isClaimable(deployer.address, deployer.address, txCode);
  console.log("Is claimable?", isClaimable);
  
  if (isClaimable) {
    console.log("Claiming...");
    const claimTx = await protocol.claim(deployer.address, txCode);
    await claimTx.wait();
    console.log("Claimed successfully!");
  } else {
    console.log("Not yet claimable - wait for settlement date.");
    const transfer = await protocol.getTransfer(deployer.address, deployer.address, txCode);
    const settleTime = new Date(Number(transfer.settlementDate) * 1000);
    console.log("Settlement date:", settleTime.toISOString());
    console.log("Current time:   ", new Date().toISOString());
  }
}

main().then(() => process.exit(0)).catch(console.error);
