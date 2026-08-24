// Hand VektesProtocolV2 ownership to the Safe (Ownable2Step: this only sets pendingOwner; the Safe must
// then acceptOwnership() — 2-of-3). Only the new Protocol is transferred; $VEK + vesting are unchanged.
//
//   node scripts/transfer-ownership-v2.js
//
// Uses PRIVATE_KEY (the current deployer/owner) + MAINNET_RPC_URL from the environment (source
// .env.deployer first), the v2 address from deployment-v2.json or V2_PROTOCOL, and SAFE_ADDRESS (or the
// known Safe). Refuses if the signer isn't the current owner, or the Safe has no code (unless FORCE=1).
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");

const env = fs.existsSync(path.join(__dirname, "..", ".env"))
  ? fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8") : "";
const get = (k) => process.env[k] || (env.match(new RegExp("^" + k + "=(.*)$", "m")) || [])[1]?.trim();

const SAFE = get("SAFE_ADDRESS") || "0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207";

function v2Address() {
  if (process.env.V2_PROTOCOL && ethers.isAddress(process.env.V2_PROTOCOL)) return process.env.V2_PROTOCOL;
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployment-v2.json"), "utf8"));
  return d.contracts.VektesProtocolV2;
}

(async () => {
  const rpc = get("MAINNET_RPC_URL"); const pk = get("PRIVATE_KEY");
  if (!rpc || !pk) throw new Error("Set MAINNET_RPC_URL and PRIVATE_KEY (source .env.deployer).");
  const provider = new ethers.JsonRpcProvider(rpc);
  const signer = new ethers.Wallet(pk, provider);
  const addr = v2Address();
  if (!ethers.isAddress(SAFE)) throw new Error("Bad SAFE_ADDRESS");

  const abi = ["function owner() view returns (address)", "function pendingOwner() view returns (address)", "function transferOwnership(address)"];
  const c = new ethers.Contract(addr, abi, signer);

  const owner = await c.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`Signer ${signer.address} is not the current owner (${owner}). Nothing to do.`);
  }
  if ((await provider.getCode(SAFE)) === "0x" && process.env.FORCE !== "1") {
    throw new Error(`Target Safe ${SAFE} has no code on this chain. Set FORCE=1 to override (danger).`);
  }

  console.log(`transferOwnership(${SAFE}) on VektesProtocolV2 ${addr} …`);
  const tx = await c.transferOwnership(SAFE);
  console.log("  tx:", tx.hash);
  await tx.wait();
  const pending = await c.pendingOwner();
  console.log("  pendingOwner now:", pending, pending.toLowerCase() === SAFE.toLowerCase() ? "✅" : "⚠️");
  console.log("\nNext: the Safe executes acceptOwnership() (2-of-3), then run: node scripts/verify-accept-v2.js");
})().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
