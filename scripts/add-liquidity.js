const { ethers } = require("hardhat");

/**
 * Seed a Uniswap-v2-style liquidity pool for $VEK.  ⚠️ POST-AUDIT / POST-LEGAL ONLY.
 *
 * This spends REAL tokens and ETH on mainnet. Do NOT run it until an audit is complete,
 * counsel has signed off on the token, and you intend to provide liquidity. Test it first
 * against a mainnet fork or a testnet router. See DEX_LISTING.md.
 *
 * Env:
 *   ROUTER=0x...        Uniswap v2 (or fork) Router02 address (required)
 *   VEK_AMOUNT=1000000  $VEK to deposit (whole tokens)
 *   PAIR=ETH            "ETH" (default) or an ERC-20 address to pair against
 *   PAIR_AMOUNT=10      amount of the pair asset (ETH, or the token in its own units)
 *   SLIPPAGE_BPS=100    max slippage in basis points (default 1%)
 */
const ROUTER_ABI = [
  "function factory() view returns (address)",
  "function WETH() view returns (address)",
  "function addLiquidityETH(address token,uint amountTokenDesired,uint amountTokenMin,uint amountETHMin,address to,uint deadline) payable returns (uint,uint,uint)",
  "function addLiquidity(address tokenA,address tokenB,uint amountADesired,uint amountBDesired,uint amountAMin,uint amountBMin,address to,uint deadline) returns (uint,uint,uint)",
];
const FACTORY_ABI = ["function getPair(address,address) view returns (address)"];
const ERC20_ABI = [
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
];

async function main() {
  const [signer] = await ethers.getSigners();
  const d = require("../deployment.json");
  const vek = d.contracts.VektesToken;

  const routerAddr = process.env.ROUTER;
  if (!routerAddr || !ethers.isAddress(routerAddr)) throw new Error("Set ROUTER to a Uniswap v2 Router02 address.");
  const slippageBps = BigInt(process.env.SLIPPAGE_BPS || "100");
  const minOf = (x) => x - (x * slippageBps) / 10000n;
  const deadline = Math.floor(Date.now() / 1000) + 1200; // 20 min

  const router = new ethers.Contract(routerAddr, ROUTER_ABI, signer);
  const vekC = new ethers.Contract(vek, ERC20_ABI, signer);
  const vekAmount = ethers.parseUnits(process.env.VEK_AMOUNT || "0", 18);
  if (vekAmount === 0n) throw new Error("Set VEK_AMOUNT (whole $VEK to deposit).");

  console.log(`Signer   : ${signer.address}`);
  console.log(`Router   : ${routerAddr}`);
  console.log(`Deposit  : ${ethers.formatUnits(vekAmount, 18)} VEK`);

  // Approve router to pull $VEK.
  await (await vekC.approve(routerAddr, vekAmount)).wait();

  const pair = (process.env.PAIR || "ETH").toUpperCase();
  if (pair === "ETH") {
    const ethAmount = ethers.parseEther(process.env.PAIR_AMOUNT || "0");
    if (ethAmount === 0n) throw new Error("Set PAIR_AMOUNT (ETH to pair).");
    console.log(`Pair     : ${ethers.formatEther(ethAmount)} ETH`);
    console.log(`Implied  : 1 VEK = ${Number(ethAmount) / Number(vekAmount)} ETH`);
    const tx = await router.addLiquidityETH(
      vek, vekAmount, minOf(vekAmount), minOf(ethAmount), signer.address, deadline, { value: ethAmount }
    );
    await tx.wait();
    console.log("Liquidity added (VEK/ETH). Tx:", tx.hash);
  } else {
    if (!ethers.isAddress(pair)) throw new Error("PAIR must be 'ETH' or an ERC-20 address.");
    const tokC = new ethers.Contract(pair, ERC20_ABI, signer);
    const dec = await tokC.decimals();
    const pairAmount = ethers.parseUnits(process.env.PAIR_AMOUNT || "0", dec);
    if (pairAmount === 0n) throw new Error("Set PAIR_AMOUNT (pair token amount).");
    await (await tokC.approve(routerAddr, pairAmount)).wait();
    const tx = await router.addLiquidity(
      vek, pair, vekAmount, pairAmount, minOf(vekAmount), minOf(pairAmount), signer.address, deadline
    );
    await tx.wait();
    console.log("Liquidity added (VEK/token). Tx:", tx.hash);
  }

  // Report the pair address.
  const factory = new ethers.Contract(await router.factory(), FACTORY_ABI, signer);
  const other = pair === "ETH" ? await router.WETH() : pair;
  console.log("Pair (LP token):", await factory.getPair(vek, other));
  console.log("\nNext: LOCK or vest the LP tokens (see DEX_LISTING.md) before announcing.");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.message || e); process.exit(1); });
