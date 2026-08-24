// Mainnet ownership-handoff verifier (pure ethers, reads MAINNET_RPC_URL from .env).
// Prints owner()/pendingOwner() per contract and whether the Safe accepting would succeed.
//   node scripts/verify-accept-mainnet.js
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");

const env = fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8");
const get = (k) => (env.match(new RegExp("^" + k + "=(.*)$", "m")) || [])[1]?.trim();

const SAFE = "0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207";
const TARGETS = {
  Token:    "0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215",
  Vesting:  "0xcC77f6D5A6669DFf68d111D5caDf87a71d6568dc",
  Protocol: "0xd0554A67EB0438a28A31adFc8D4CfBb4ec50E8B7",
};
const SEL = { owner: "0x8da5cb5b", pendingOwner: "0xe30c3978", acceptOwnership: "0x79ba5097" };
const addr = (w) => ethers.getAddress("0x" + w.slice(26));

(async () => {
  const p = new ethers.JsonRpcProvider(get("MAINNET_RPC_URL"));
  let all = true;
  for (const [name, a] of Object.entries(TARGETS)) {
    const owner = addr(await p.call({ to: a, data: SEL.owner }));
    const pending = addr(await p.call({ to: a, data: SEL.pendingOwner }));
    const done = owner.toLowerCase() === SAFE.toLowerCase();
    let sim;
    try { await p.call({ from: SAFE, to: a, data: SEL.acceptOwnership }); sim = "OK"; }
    catch (e) { sim = "REVERT " + (e.shortMessage || e.message); }
    all = all && done;
    console.log(
      name.padEnd(9),
      done ? "✅ owner=Safe" : "⏳ owner=" + owner,
      "| pending=" + (pending === ethers.ZeroAddress ? "none" : pending === SAFE ? "Safe" : pending),
      "| accept-sim=" + sim
    );
  }
  console.log("\n" + (all ? "HANDOFF COMPLETE — all three owned by the Safe." : "Pending: Safe must acceptOwnership() on each ⏳ contract (2-of-3)."));
})().catch((e) => { console.error(e); process.exit(1); });
