/**
 * Standalone claim (no Hardhat) — resolves ethers/dotenv from this package and
 * uses absolute paths, so it runs from any working directory.
 *   node scripts/claim-standalone.js
 */
const path = require("path");
const ROOT = path.resolve(__dirname, "..");
require("dotenv").config({ path: path.join(ROOT, ".env") });
const { ethers } = require("ethers");
const d = require(path.join(ROOT, "deployment.json"));

const ABI = [
  "function isClaimable(address,address,bytes32) view returns (bool)",
  "function claim(address,bytes32)",
  "function getTransfer(address,address,bytes32) view returns (tuple(address token,address sender,address recipient,uint256 amount,uint256 fee,uint256 settlementDate,uint256 createdAt,bytes32 txCode,bool claimed,bool cancelled))",
];

(async () => {
  const provider = new ethers.JsonRpcProvider(process.env.SEPOLIA_RPC_URL);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const proto = new ethers.Contract(d.contracts.VektesProtocol, ABI, wallet);
  const me = wallet.address;
  const txCode = ethers.encodeBytes32String("SCHED-001");

  const claimable = await proto.isClaimable(me, me, txCode);
  console.log("Is claimable?", claimable);

  if (claimable) {
    const tx = await proto.claim(me, txCode);
    console.log("Claiming... tx:", tx.hash);
    await tx.wait();
    console.log("Claimed successfully! 500 VEK released to", me);
  } else {
    const t = await proto.getTransfer(me, me, txCode);
    console.log("Already claimed? ", t.claimed);
    console.log("Settlement date: ", new Date(Number(t.settlementDate) * 1000).toISOString());
    console.log("Current time:    ", new Date().toISOString());
  }
})().catch((e) => {
  console.error("Error:", e.shortMessage || e.message);
  process.exit(1);
});
