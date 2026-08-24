// $VEK on-chain distribution snapshot (pure ethers, read-only). Reads MAINNET_RPC_URL from .env if present,
// else a public node. Prints holder balances, %, and the supply-API circulating figure, at a specific block.
//   node scripts/token-distribution.js
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");

function rpc() {
  try {
    const env = fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8");
    const m = env.match(/^\s*MAINNET_RPC_URL\s*=\s*(.+)$/m);
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  } catch {}
  return "https://ethereum-rpc.publicnode.com";
}

const VEK = "0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215";
const HOLDERS = {
  "Gnosis Safe (treasury/owner)":      "0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207",
  "UNCX Token Vesting (insider lock)": "0xA98F06312b7614523d0f5e725e15fd20fB1b99F5",
  "VektesVesting contract":            "0xcC77f6D5A6669DFf68d111D5caDf87a71d6568dc",
  "Uniswap v3 VEK/USDT pool (LP)":     "0x95a03a0E0b09030Ef6a420735e84a82bB9D9244d",
  "Burn address (0x...dEaD)":          "0x000000000000000000000000000000000000dEaD",
  "Deployer (throwaway EOA)":          "0xDfc04EFE41332098fb621E357FE958ab67c15A8a",
};
const ABI = [
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

(async () => {
  const provider = new ethers.JsonRpcProvider(rpc());
  const c = new ethers.Contract(VEK, ABI, provider);
  const [net, block, dec, total] = await Promise.all([
    provider.getNetwork(), provider.getBlockNumber(), c.decimals(), c.totalSupply(),
  ]);
  const d = Number(dec);
  const f = (x) => Number(ethers.formatUnits(x, d));
  const fmt = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  const pct = (x) => (Number(x) * 100 / Number(total)).toFixed(2) + "%";

  console.log(`$VEK distribution — chainId ${net.chainId} @ block ${block}`);
  console.log(`Token ${VEK}   total supply ${fmt(f(total))} (fixed)\n`);

  let accounted = 0n;
  const rows = {};
  for (const [label, addr] of Object.entries(HOLDERS)) {
    const b = await c.balanceOf(addr);
    rows[label] = b; accounted += b;
    console.log(label.padEnd(36), fmt(f(b)).padStart(15), " " + pct(b));
  }
  const other = total - accounted;
  console.log("-".repeat(63));
  console.log("Public wallets (everything else)".padEnd(36), fmt(f(other)).padStart(15), " " + pct(other));

  const circ = total - rows["Gnosis Safe (treasury/owner)"] - rows["UNCX Token Vesting (insider lock)"] - rows["VektesVesting contract"];
  console.log(`\nCirculating (supply-API: total - Safe - UNCX-vesting - VektesVesting): ${fmt(f(circ))} (${pct(circ)})`);
})().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
