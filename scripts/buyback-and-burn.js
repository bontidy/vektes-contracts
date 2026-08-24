// Vektes v2 buy-and-burn keeper (pure-ethers, no hardhat runtime).
//
// Design: the settlement contract deliberately holds NO DEX router — it only
// ACCRUES in-kind fees per token and lets the owner sweep them to the treasury via withdrawFees(). The
// actual "buy $VEK and burn" step happens OFF the escrow contract, so a router bug can never threaten
// escrowed user funds. This keeper:
//   1. Reports accrued fees per asset (the ETH+USDC+USDT basket).
//   2. Optionally sweeps them to the treasury (ACTION=sweep) — only works if PRIVATE_KEY owns the protocol
//      (on mainnet the owner is the 2-of-3 Safe, so the sweep is a Safe tx, not a keeper key).
//   3. Prints the buy-and-burn hand-off (treasury swaps the basket -> $VEK -> 0x…dEaD via an aggregator or
//      a future dedicated buyback contract). Dormant while the launch is fee-free (0 bps).
//
// Env: RPC_URL, PROTOCOL (v2 address), optional USDC/USDT addresses, optional PRIVATE_KEY (for ACTION=sweep),
//      ACTION=report|sweep (default report), MIN_SWEEP (skip dust, in USD6-ish base units per token).

const { ethers } = require("ethers");

const BURN = "0x000000000000000000000000000000000000dEaD";
const PROTOCOL_ABI = [
  "function accruedFees(address) view returns (uint256)",
  "function treasury() view returns (address)",
  "function owner() view returns (address)",
  "function withdrawFees(address token, uint256 amount)",
];
const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

async function tokenMeta(provider, addr) {
  if (addr === ethers.ZeroAddress) return { symbol: "ETH", decimals: 18 };
  const t = new ethers.Contract(addr, ERC20_ABI, provider);
  try {
    return { symbol: await t.symbol(), decimals: Number(await t.decimals()) };
  } catch {
    return { symbol: addr.slice(0, 8), decimals: 18 };
  }
}

async function main() {
  const rpc = process.env.RPC_URL;
  const protocolAddr = process.env.PROTOCOL;
  if (!rpc || !protocolAddr) throw new Error("Set RPC_URL and PROTOCOL (v2 address).");
  const action = (process.env.ACTION || "report").toLowerCase();

  const provider = new ethers.JsonRpcProvider(rpc);
  const protocol = new ethers.Contract(protocolAddr, PROTOCOL_ABI, provider);

  // The fee basket: native ETH + whichever stablecoins are configured.
  const basket = [ethers.ZeroAddress];
  if (process.env.USDC) basket.push(process.env.USDC);
  if (process.env.USDT) basket.push(process.env.USDT);

  const treasury = await protocol.treasury();
  console.log(`Vektes v2 buy-and-burn keeper — protocol ${protocolAddr}`);
  console.log(`Treasury (sweep destination): ${treasury}\n`);

  const sweepable = [];
  for (const token of basket) {
    const { symbol, decimals } = await tokenMeta(provider, token);
    const accrued = await protocol.accruedFees(token);
    console.log(`  ${symbol.padEnd(6)} accrued fees: ${ethers.formatUnits(accrued, decimals)}`);
    const min = BigInt(process.env.MIN_SWEEP || "0");
    if (accrued > 0n && accrued >= min) sweepable.push({ token, symbol, decimals, accrued });
  }

  if (action !== "sweep") {
    console.log("\n(report only) Buy-and-burn hand-off, once fees are non-zero and accrued:");
    console.log("  1. Owner (Safe) calls withdrawFees(token, amount) → moves the basket to the treasury.");
    console.log(`  2. Treasury swaps the basket → $VEK (Uniswap/aggregator) and sends $VEK to ${BURN}.`);
    console.log("  Run with ACTION=sweep and an owner PRIVATE_KEY to execute step 1 (test/dev only).");
    return;
  }

  // ACTION=sweep — execute step 1 (requires the owner key; on mainnet this is a Safe tx instead).
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error("ACTION=sweep needs PRIVATE_KEY that owns the protocol.");
  const signer = new ethers.Wallet(pk, provider);
  const owner = await protocol.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`Signer ${signer.address} is not the owner (${owner}). On mainnet, sweep via the Safe.`);
  }
  const withSigner = protocol.connect(signer);
  for (const f of sweepable) {
    console.log(`\nSweeping ${ethers.formatUnits(f.accrued, f.decimals)} ${f.symbol} → treasury...`);
    const tx = await withSigner.withdrawFees(f.token, f.accrued);
    await tx.wait();
    console.log(`  ok: ${tx.hash}`);
  }
  if (!sweepable.length) console.log("\nNothing to sweep.");
  console.log(`\nNext (off-chain / treasury): swap the swept basket → $VEK → ${BURN}.`);
}

main().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
