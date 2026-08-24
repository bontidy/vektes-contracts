// VEK market monitor — live on-chain dashboard (no third-party APIs).
//   npm run monitor        (or: node scripts/monitor.js)
// Reports price, valuation, pool depth/slippage, 24h volume & flow, supply, locks.
const fs = require("fs");
const path = require("path");
const ethers = require("ethers");

const env = fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8");
const RPC = (env.match(/^MAINNET_RPC_URL=(.*)$/m) || [])[1]?.trim();

const A = {
  VEK: "0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215",
  USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  POOL: "0x95a03a0E0b09030Ef6a420735e84a82bB9D9244d",
  SAFE: "0xBdCDb466c70E21A985E7eA02Be6E838aD5c00207",
  VESTING: "0xA98F06312b7614523d0f5e725e15fd20fB1b99F5",
  LIQLOCK: "0xFD235968e65B0990584585763f837A5b5330e6DE",
  DEPLOYER: "0xDfc04EFE41332098fb621E357FE958ab67c15A8a",
  DEAD: "0x000000000000000000000000000000000000dEaD",
};
const erc = ["function balanceOf(address) view returns(uint256)", "function totalSupply() view returns(uint256)"];
const poolAbi = ["function slot0() view returns(uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16,uint8,bool)"];
const SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const fmt = (n, d = 2) => Number(n).toLocaleString("en-US", { maximumFractionDigits: d });
const bar = "═".repeat(56);

(async () => {
  const p = new ethers.JsonRpcProvider(RPC);
  const vek = new ethers.Contract(A.VEK, erc, p);
  const usdt = new ethers.Contract(A.USDT, erc, p);
  const pool = new ethers.Contract(A.POOL, poolAbi, p);

  const [s0, block, poolVek, poolUsdt, safeVek, vestVek, deadVek, deployVek] = await Promise.all([
    pool.slot0(), p.getBlockNumber(),
    vek.balanceOf(A.POOL), usdt.balanceOf(A.POOL),
    vek.balanceOf(A.SAFE), vek.balanceOf(A.VESTING), vek.balanceOf(A.DEAD), vek.balanceOf(A.DEPLOYER),
  ]);

  // price: token0=VEK(18), token1=USDT(6). USDT-per-VEK = (sqrtP/2^96)^2 * 10^(18-6)
  const price = (Number(s0.sqrtPriceX96) / 2 ** 96) ** 2 * 1e12;
  const TOTAL = 1_000_000_000;
  const fdv = price * TOTAL;
  const rVek = Number(ethers.formatUnits(poolVek, 18));   // reserves (float approx of the pool)
  const rUsdt = Number(ethers.formatUnits(poolUsdt, 6));
  const tvl = rVek * price + rUsdt;

  // supply breakdown
  const safe = Number(ethers.formatUnits(safeVek, 18));
  const vesting = Number(ethers.formatUnits(vestVek, 18));
  const dead = Number(ethers.formatUnits(deadVek, 18));
  const deployer = Number(ethers.formatUnits(deployVek, 18));
  const circulating = TOTAL - safe - vesting - dead - deployer; // public float (pool + traders)
  const circMcap = circulating * price;

  // depth: constant-product approx on pool reserves — price move for a given USD buy/sell
  const k = rVek * rUsdt;
  const impact = (usd, side) => {
    if (side === "buy") { const u2 = rUsdt + usd, v2 = k / u2; return ((u2 / v2) / (rUsdt / rVek) - 1) * 100; }
    const u2 = rUsdt - usd, v2 = k / u2; return (1 - (u2 / v2) / (rUsdt / rVek)) * 100;
  };

  // Recent flow from Swap events. NOTE: Alchemy free tier caps eth_getLogs at 10 blocks,
  // so we sample a short recent window. For authoritative 24h volume, see DexScreener.
  let vol = 0, buys = 0, sells = 0, swaps = 0, scanned = 0;
  const chunk = 10, windowBlocks = 200, from0 = block - windowBlocks;
  for (let f = from0; f <= block; f += chunk) {
    const to = Math.min(f + chunk - 1, block);
    try {
      const logs = await p.getLogs({ address: A.POOL, topics: [SWAP_TOPIC], fromBlock: f, toBlock: to });
      scanned += to - f + 1;
      for (const l of logs) {
        swaps++;
        const amount1 = BigInt.asIntN(256, BigInt("0x" + l.data.slice(2 + 64, 2 + 128))); // 2nd int256 = USDT delta
        const usdtDelta = Number(amount1) / 1e6;
        vol += Math.abs(usdtDelta);
        if (usdtDelta > 0) buys++; else sells++; // USDT into pool = someone bought VEK
      }
    } catch (e) { /* skip 10-block ranges that error */ }
  }

  // locks
  const NPM = new ethers.Contract("0xC36442b4a4522E871399CD717aBDD847Ab11FE88", ["function ownerOf(uint256) view returns(address)"], p);
  const lpOwner = await NPM.ownerOf(1344498).catch(() => "?");
  const liqLocked = lpOwner.toLowerCase() === A.LIQLOCK.toLowerCase();

  const out = [];
  out.push("\n" + bar, "  VEK MARKET MONITOR   block " + block + "   " + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC", bar);
  out.push("PRICE & VALUATION");
  out.push(`  Price:            $${price.toFixed(6)} /VEK`);
  out.push(`  FDV:              $${fmt(fdv)}   (price x 1B)`);
  out.push(`  Circ. market cap: $${fmt(circMcap)}   (float ${fmt(circulating, 0)} VEK)`);
  out.push("\nPOOL (Uniswap v3, 1%)");
  out.push(`  Reserves:  ${fmt(rVek, 0)} VEK  +  ${fmt(rUsdt, 0)} USDT`);
  out.push(`  TVL:       $${fmt(tvl)}`);
  out.push("\nDEPTH / SLIPPAGE (approx price move)");
  out.push(`  Trade      BUY impact    SELL impact`);
  for (const usd of [1000, 5000, 10000, 25000, 50000])
    out.push(`  $${String(fmt(usd, 0)).padEnd(8)}  +${impact(usd, "buy").toFixed(1).padStart(5)}%      -${impact(usd, "sell").toFixed(1).padStart(5)}%`);
  out.push(`\nRECENT FLOW (last ${scanned} blocks ≈ ${Math.round(scanned * 12 / 60)} min)`);
  out.push(`  Volume: $${fmt(vol)}   Swaps: ${swaps}   Buys: ${buys}   Sells: ${sells}`);
  out.push(`  Full 24h volume/txns -> DexScreener: dexscreener.com/ethereum/${A.POOL}`);
  out.push("\nSUPPLY  (total 1,000,000,000)");
  out.push(`  Multisig (Safe):   ${fmt(safe, 0).padStart(13)} VEK  (${(safe / TOTAL * 100).toFixed(1)}%)`);
  out.push(`  Vesting (locked):  ${fmt(vesting, 0).padStart(13)} VEK  (${(vesting / TOTAL * 100).toFixed(1)}%)`);
  out.push(`  In pool:           ${fmt(rVek, 0).padStart(13)} VEK`);
  out.push(`  Circulating float: ${fmt(circulating, 0).padStart(13)} VEK  (${(circulating / TOTAL * 100).toFixed(1)}%)`);
  if (dead > 0) out.push(`  Burned:            ${fmt(dead, 0).padStart(13)} VEK`);
  out.push("\nSECURITY / LOCKS");
  out.push(`  Liquidity:  ${liqLocked ? "LOCKED in UNCX (LP #1344498)" : "NOT locked (owner " + lpOwner + ")"}`);
  out.push(`  Vesting:    ${fmt(vesting, 0)} VEK in UNCX (1yr cliff + 3yr linear)`);
  out.push(`  Ownership:  2-of-3 Gnosis Safe`);
  out.push(bar + "\n");
  console.log(out.join("\n"));
})().catch((e) => { console.error(e); process.exit(1); });
