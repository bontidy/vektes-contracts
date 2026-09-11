// Generate a FRESH, throwaway deployer key for the VektesProtocolV2 mainnet deploy (prereq #2: don't reuse
// the old .env key; a fresh key holds nothing after ownership is handed to the Safe, so it's disposable).
// Writes .env.deployer (git-ignored, 0600). Discard the file after the handoff completes.
//
//   node scripts/new-deployer.js         (refuses to overwrite an existing .env.deployer)
//   node scripts/new-deployer.js --force (replace it)
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");

const OUT = path.join(__dirname, "..", ".env.deployer");
if (fs.existsSync(OUT) && !process.argv.includes("--force")) {
  console.error(".env.deployer already exists — it may hold a funded key. Re-run with --force to replace.");
  process.exit(1);
}

const w = ethers.Wallet.createRandom();
fs.writeFileSync(OUT,
`# FRESH throwaway deployer for the VektesProtocolV2 mainnet deploy. GIT-IGNORED. Never commit/share.
# Delete this file once ownership is handed to the Safe (the key then holds nothing important).
DEPLOYER_ADDRESS=${w.address}
PRIVATE_KEY=${w.privateKey}
`, { mode: 0o600 });

console.log("Fresh deployer generated → .env.deployer (git-ignored)\n");
console.log("  Deployer address:  " + w.address);
console.log("  Private key:       written to .env.deployer (not printed here)\n");
console.log("TURNKEY DEPLOY (mainnet):");
console.log("  1. Fund " + w.address + " with ~0.05 ETH (gas only).");
console.log("  2. Load the throwaway key into your shell:");
console.log("       set -a; source .env.deployer; set +a          # exports PRIVATE_KEY (overrides .env)");
console.log("  3. Deploy (fee-free launch, reuses existing $VEK + Safe treasury):");
console.log("       TREASURY_ADDRESS=<SAFE> \\");
console.log("       VEK_TOKEN=0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215 \\");
console.log("       SUPPORT_STABLES=1 FREE_LAUNCH=1 \\");
console.log("       WETH_ADDRESS=0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 \\");
console.log("       npx hardhat run scripts/deploy-v2.js --network mainnet");
console.log("  4. Verify on Etherscan (constructor = treasury, weth):");
console.log("       npm run verify -- --network mainnet <V2_ADDRESS> <SAFE> 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2");
console.log("  5. Hand ownership to the Safe:  node scripts/transfer-ownership-v2.js");
console.log("  6. Safe executes acceptOwnership() (2-of-3), then:  node scripts/verify-accept-v2.js");
console.log("  7. Delete .env.deployer (the throwaway key is done).\n");
console.log("See DEPLOY-V2-RUNBOOK.md for the full sequence + prerequisites.");
