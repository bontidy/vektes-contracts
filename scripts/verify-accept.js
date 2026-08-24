// Standalone ownership-handoff verifier (no Hardhat network needed).
// Reads the Sepolia RPC from .env and checks, for each contract:
//   - current owner()  and  pendingOwner()
//   - whether acceptOwnership() called *from the Safe* would succeed (eth_call sim)
// Use before/after executing the Safe acceptOwnership tx.
//   node scripts/verify-accept.js
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");

const env = fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8");
const get = (k) => {
  const m = env.match(new RegExp("^" + k + "=(.*)$", "m"));
  return m ? m[1].trim() : null;
};
const rpc = get("SEPOLIA_RPC_URL") || get("RPC_URL") || get("ALCHEMY_SEPOLIA_URL");

const SAFE = "0x6ec24b860551a3491fDb9E4AD78C5Ca751106BeF";
const TARGETS = {
  Protocol: "0x9bE4B986763C96F93Cc31815519a81dd205D7A6e",
  Token:    "0x7Be5ffbef7598581B9d5051A23DcE16Dba6f2218",
  Vesting:  "0x7d35864EA8a4f2e9668689947fB5cA84611CC95a",
};
const SEL = { owner: "0x8da5cb5b", pendingOwner: "0xe30c3978", acceptOwnership: "0x79ba5097" };
const addr = (word) => ethers.getAddress("0x" + word.slice(26));

(async () => {
  if (!rpc) throw new Error("No Sepolia RPC URL found in .env");
  const p = new ethers.JsonRpcProvider(rpc);
  // Safe's internal tx nonce lives in contract storage, not the account nonce; read nonce().
  let safeNonce;
  try { safeNonce = BigInt(await p.call({ to: SAFE, data: "0xaffed0e0" })).toString(); }
  catch { safeNonce = "?"; }
  console.log("block", await p.getBlockNumber(), "| Safe nonce", safeNonce, "\n");

  let allOwned = true;
  for (const [name, a] of Object.entries(TARGETS)) {
    const owner = addr(await p.call({ to: a, data: SEL.owner }));
    const pending = addr(await p.call({ to: a, data: SEL.pendingOwner }));
    const ownedBySafe = owner.toLowerCase() === SAFE.toLowerCase();
    let sim;
    try { await p.call({ from: SAFE, to: a, data: SEL.acceptOwnership }); sim = "OK"; }
    catch (e) { sim = "REVERT " + (e.shortMessage || e.message); }
    allOwned = allOwned && ownedBySafe;
    console.log(
      name.padEnd(9),
      ownedBySafe ? "✅ owner=Safe" : "⏳ owner=" + owner,
      "| pending=" + (pending === ethers.ZeroAddress ? "none" : pending === SAFE ? "Safe" : pending),
      "| accept-sim=" + sim
    );
  }
  console.log("\n" + (allOwned ? "HANDOFF COMPLETE — all three owned by the Safe." : "Pending: execute acceptOwnership() from the Safe on any contract not yet ✅."));
})().catch((e) => { console.error(e); process.exit(1); });
