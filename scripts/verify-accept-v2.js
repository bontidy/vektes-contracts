// v2 ownership-handoff verifier (pure ethers). Checks that the Safe owns VektesProtocolV2 and that a
// pending acceptOwnership() would succeed. Only the new Protocol is checked — the $VEK token and vesting
// are unchanged from v1 and already Safe-owned (see verify-accept-mainnet.js for those).
//
//   node scripts/verify-accept-v2.js
//
// Reads MAINNET_RPC_URL (+ optional SAFE_ADDRESS) from .env, and the v2 address from deployment-v2.json
// (contracts.VektesProtocolV2) or the V2_PROTOCOL env var.
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");

// Env vars win; .env is a fallback and optional (a clean machine with exported vars works).
const envPath = path.join(__dirname, "..", ".env");
const env = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
const get = (k) => process.env[k] || (env.match(new RegExp("^" + k + "=(.*)$", "m")) || [])[1]?.trim();

const SAFE = get("SAFE_ADDRESS") || "0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207";

function v2Address() {
  if (process.env.V2_PROTOCOL && ethers.isAddress(process.env.V2_PROTOCOL)) return process.env.V2_PROTOCOL;
  try {
    const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployment-v2.json"), "utf8"));
    const a = d.contracts && d.contracts.VektesProtocolV2;
    if (a && ethers.isAddress(a)) return a;
  } catch {}
  throw new Error("Set V2_PROTOCOL=0x… or deploy first (deployment-v2.json).");
}

const SEL = { owner: "0x8da5cb5b", pendingOwner: "0xe30c3978", acceptOwnership: "0x79ba5097" };
const addr = (w) => ethers.getAddress("0x" + w.slice(26));

(async () => {
  const rpc = get("MAINNET_RPC_URL");
  if (!rpc) throw new Error("MAINNET_RPC_URL not set in .env");
  const p = new ethers.JsonRpcProvider(rpc);
  const a = v2Address();

  const owner = addr(await p.call({ to: a, data: SEL.owner }));
  const pending = addr(await p.call({ to: a, data: SEL.pendingOwner }));
  const done = owner.toLowerCase() === SAFE.toLowerCase();

  let sim;
  try { await p.call({ from: SAFE, to: a, data: SEL.acceptOwnership }); sim = "OK"; }
  catch (e) { sim = "REVERT " + (e.shortMessage || e.message); }

  console.log("VektesProtocolV2:", a);
  console.log("  Safe:         ", SAFE);
  console.log("  owner():      ", owner, done ? "✅ = Safe" : "⏳ NOT Safe");
  console.log("  pendingOwner():", pending === ethers.ZeroAddress ? "none" : pending === SAFE ? "Safe (awaiting accept)" : pending);
  console.log("  accept-sim:   ", sim, "(OK = the Safe's acceptOwnership() would succeed)");
  console.log("\n" + (done
    ? "HANDOFF COMPLETE — VektesProtocolV2 is owned by the Safe."
    : pending === SAFE
      ? "PENDING — run the Safe's acceptOwnership() (2-of-3) on the contract above."
      : "NOT STARTED — deployer must transferOwnership(Safe) first (scripts/transfer-ownership-v2.js)."));
})().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
