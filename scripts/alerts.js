// VEK alert checker — run on a schedule (Task Scheduler). Compares against thresholds,
// logs to alerts.log, and pops a desktop notification on any trigger.
//   node scripts/alerts.js
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const ethers = require("ethers");

// ── Thresholds (edit these) ────────────────────────────────────────────────
const CFG = {
  PRICE_MOVE_PCT: 10,     // alert if price moved >= this % since last check
  PRICE_LOW: 0.008,       // alert if price drops below this
  PRICE_HIGH: 0.030,      // alert if price rises above this
  TVL_DROP_PCT: 20,       // alert if pool TVL falls >= this % since last check
  LARGE_SWAP_USD: 5000,   // alert on any single swap >= this (recent window)
  STABLE_MOVE_PCT: 3,     // a check is "calm" if price moved < this % since last check
  STABLE_CHECKS: 6,       // this many consecutive calm checks (~90 min) => "settled" ping
};
// ───────────────────────────────────────────────────────────────────────────

const ROOT = path.join(__dirname, "..");
const env = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
const RPC = (env.match(/^MAINNET_RPC_URL=(.*)$/m) || [])[1].trim();
const STATE = path.join(ROOT, "alerts-state.json");
const LOG = path.join(ROOT, "alerts.log");

const A = {
  VEK: "0xb4fa28e9dBA552dF8a55579Bc9494f0F7486d215",
  USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  POOL: "0x95a03a0E0b09030Ef6a420735e84a82bB9D9244d",
  VESTING: "0xA98F06312b7614523d0f5e725e15fd20fB1b99F5",
  LIQLOCK: "0xFD235968e65B0990584585763f837A5b5330e6DE",
  NPM: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
};
const SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

function notify(msg) {
  // non-blocking Windows balloon tip; falls back silently to the log if unavailable
  const ps = `[reflection.assembly]::LoadWithPartialName('System.Windows.Forms')>$null;` +
    `$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Warning;` +
    `$n.Visible=$true;$n.ShowBalloonTip(15000,'VEK Alert',@'\n${msg.replace(/'/g, "''")}\n'@,'Warning');Start-Sleep -Seconds 6;$n.Dispose()`;
  execFile("powershell", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], () => {});
}

(async () => {
  const p = new ethers.JsonRpcProvider(RPC);
  const pool = new ethers.Contract(A.POOL, ["function slot0() view returns(uint160 sqrtPriceX96,int24,uint16,uint16,uint16,uint8,bool)"], p);
  const vek = new ethers.Contract(A.VEK, ["function balanceOf(address) view returns(uint256)"], p);
  const usdt = new ethers.Contract(A.USDT, ["function balanceOf(address) view returns(uint256)"], p);
  const npm = new ethers.Contract(A.NPM, ["function ownerOf(uint256) view returns(address)"], p);

  const [s0, block, pVek, pUsdt, vestVek, lpOwner] = await Promise.all([
    pool.slot0(), p.getBlockNumber(), vek.balanceOf(A.POOL), usdt.balanceOf(A.POOL),
    vek.balanceOf(A.VESTING), npm.ownerOf(1344498).catch(() => "?"),
  ]);
  const price = (Number(s0.sqrtPriceX96) / 2 ** 96) ** 2 * 1e12;
  const tvl = Number(ethers.formatUnits(pVek, 18)) * price + Number(ethers.formatUnits(pUsdt, 6));
  const vesting = Number(ethers.formatUnits(vestVek, 18));

  // recent large swaps (free tier: 10-block getLogs; scan last ~30 blocks)
  let bigSwap = 0;
  for (let f = block - 29; f <= block; f += 10) {
    try {
      const logs = await p.getLogs({ address: A.POOL, topics: [SWAP_TOPIC], fromBlock: f, toBlock: Math.min(f + 9, block) });
      for (const l of logs) {
        const u = Math.abs(Number(BigInt.asIntN(256, BigInt("0x" + l.data.slice(66, 130)))) / 1e6);
        if (u > bigSwap) bigSwap = u;
      }
    } catch (e) { /* skip */ }
  }

  const prev = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
  const alerts = [];
  if (prev.price) {
    const mv = (price - prev.price) / prev.price * 100;
    if (Math.abs(mv) >= CFG.PRICE_MOVE_PCT) alerts.push(`Price moved ${mv > 0 ? "+" : ""}${mv.toFixed(1)}% -> $${price.toFixed(6)}`);
    if (prev.tvl && tvl <= prev.tvl * (1 - CFG.TVL_DROP_PCT / 100)) alerts.push(`TVL dropped ${((1 - tvl / prev.tvl) * 100).toFixed(0)}% -> $${Math.round(tvl).toLocaleString()}`);
  }
  if (price < CFG.PRICE_LOW) alerts.push(`Price below $${CFG.PRICE_LOW}: $${price.toFixed(6)}`);
  if (price > CFG.PRICE_HIGH) alerts.push(`Price above $${CFG.PRICE_HIGH}: $${price.toFixed(6)}`);
  if (bigSwap >= CFG.LARGE_SWAP_USD) alerts.push(`Large swap: ~$${Math.round(bigSwap).toLocaleString()}`);
  if (lpOwner !== "?" && lpOwner.toLowerCase() !== A.LIQLOCK.toLowerCase()) alerts.push(`⚠ LIQUIDITY UNLOCKED — LP #1344498 owner is now ${lpOwner}`);
  if (prev.vesting && vesting < prev.vesting - 1) alerts.push(`⚠ Vesting balance fell: ${Math.round(vesting).toLocaleString()} VEK (was ${Math.round(prev.vesting).toLocaleString()})`);

  // "settled" detector — fires once when price has been calm for STABLE_CHECKS in a row
  let stableCount = prev.stableCount || 0, stabilityNotified = prev.stabilityNotified || false;
  if (prev.price != null) {
    const mvAbs = Math.abs((price - prev.price) / prev.price * 100);
    if (mvAbs < CFG.STABLE_MOVE_PCT) stableCount++;
    else { stableCount = 0; stabilityNotified = false; }
  }
  if (stableCount >= CFG.STABLE_CHECKS && !stabilityNotified) {
    alerts.push(`Price SETTLED ~$${price.toFixed(6)} (<${CFG.STABLE_MOVE_PCT}% moves for ~${Math.round(CFG.STABLE_CHECKS * 15 / 60)}h) — good window to deploy concentrated liquidity`);
    stabilityNotified = true;
  }

  const ts = new Date().toISOString().slice(0, 19).replace("T", " ");
  if (alerts.length) {
    const line = alerts.map((a) => `[${ts}] ${a}`).join("\n");
    fs.appendFileSync(LOG, line + "\n");
    console.log(line);
    notify(alerts.join("\n"));
  } else {
    console.log(`[${ts}] ok  $${price.toFixed(6)}  TVL $${Math.round(tvl).toLocaleString()}  (no alerts)`);
  }
  fs.writeFileSync(STATE, JSON.stringify({ price, tvl, vesting, block, ts, stableCount, stabilityNotified }, null, 2));
})().catch((e) => { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ERROR ${e.message}\n`); process.exit(1); });
