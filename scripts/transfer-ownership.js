const { ethers } = require("hardhat");

/**
 * Transfer ownership of all three Vektes contracts to a multisig (e.g. Gnosis Safe).
 *
 *   MULTISIG_ADDRESS=0xYourSafe npm run transfer-ownership -- --network sepolia
 *
 * Safety: the target must be a CONTRACT (a Safe is a contract). Transferring an
 * OZ Ownable (single-step) to a wrong/EOA address is IRREVERSIBLE — set FORCE=1
 * only if you truly intend an EOA owner.
 */
async function main() {
  const [signer] = await ethers.getSigners();
  const d = require("../deployment.json");

  const raw = process.env.MULTISIG_ADDRESS;
  if (!raw || !ethers.isAddress(raw)) {
    throw new Error("Set MULTISIG_ADDRESS in .env to your multisig (Gnosis Safe) address (0x...).");
  }
  const target = ethers.getAddress(raw); // checksums / validates

  const code = await ethers.provider.getCode(target);
  if (code === "0x" && process.env.FORCE !== "1") {
    throw new Error(
      `Target ${target} has NO code — expected a multisig contract (Gnosis Safe).\n` +
      `If you really mean an EOA owner, re-run with FORCE=1 (not recommended).`
    );
  }

  console.log("Signer   :", signer.address);
  console.log("New owner:", target, code === "0x" ? "(EOA — FORCED)" : "(contract)");
  console.log("");

  const names = ["VektesProtocol", "VektesToken", "VektesVesting"];
  for (const name of names) {
    const c = await ethers.getContractAt(name, d.contracts[name]);
    const cur = await c.owner();

    if (cur.toLowerCase() === target.toLowerCase()) {
      console.log(`${name.padEnd(15)} already owned by target — skipping`);
      continue;
    }
    if (cur.toLowerCase() !== signer.address.toLowerCase()) {
      console.log(`${name.padEnd(15)} WARNING: signer is not current owner (${cur}) — skipping`);
      continue;
    }

    process.stdout.write(`${name.padEnd(15)} initiating transfer -> ${target} ... `);
    await (await c.transferOwnership(target)).wait();
    console.log("pending (awaiting acceptance).");
  }

  console.log("\nStep 1 (initiate) done — contracts use Ownable2Step, so ownership is now PENDING.");
  console.log("Step 2: from the multisig, call acceptOwnership() on EACH contract");
  console.log("        (Safe UI -> New transaction -> Transaction Builder).");
  console.log("Verify with:  npm run check-owners -- --network <net>");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.message || e); process.exit(1); });
