const { ethers } = require("hardhat");

// Prints the current owner of each deployed Vektes contract.
async function main() {
  const d = require("../deployment.json");
  console.log("Network:", (await ethers.provider.getNetwork()).name, "\n");
  for (const name of ["VektesProtocol", "VektesToken", "VektesVesting"]) {
    const c = await ethers.getContractAt(name, d.contracts[name]);
    const owner = await c.owner();
    let pending = ethers.ZeroAddress;
    try { pending = await c.pendingOwner(); } catch {}
    const pendingStr = pending === ethers.ZeroAddress ? "" : `  (pending accept: ${pending})`;
    console.log(name.padEnd(15), d.contracts[name], " owner:", owner + pendingStr);
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.message || e); process.exit(1); });
