// Sepolia rehearsal for the v2 mainnet cutover — exercises the flows the dApp / Alaru will use against the
// freshly deployed testnet contract (deployment-sepolia.json), from the deployer key:
//   1. instant ERC-20 send (Alaru's path: 6-arg send with maxFee = 1% cap)
//   2. scheduled ERC-20 send -> reject before release (refund)
//   3. scheduled ERC-20 send -> permissionless release after the date
//   4. scheduled NATIVE send to a non-payable contract -> release -> delivered as WETH (PayoutWrapped)
//   5. read-backs: owner, WETH, fee tiers, supported tokens
// The ERC-20 "credit + withdraw" path needs a blocklisting token and is covered by the unit tests.
//
//   SEPOLIA_RPC_URL=<rpc> npx hardhat run scripts/sepolia-rehearsal.js --network sepolia
const { ethers } = require("hardhat");
const fs = require("fs");

const IWETH = ["function balanceOf(address) view returns (uint256)"];

async function main() {
  const [me] = await ethers.getSigners();
  const d = JSON.parse(fs.readFileSync("deployment-sepolia.json", "utf8"));
  const P = d.contracts.VektesProtocolV2, USDT = d.contracts.tUSDT;
  const proto = await ethers.getContractAt("VektesProtocolV2", P);
  const usdt = await ethers.getContractAt("MockERC20", USDT);
  const weth = await proto.WETH();
  const code = (s) => ethers.encodeBytes32String(s + "-" + Date.now().toString(36));
  const maxFee = (a) => (a * 1000n) / 100000n;
  const log = (k, v) => console.log(k.padEnd(34), v);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Public RPCs are load-balanced; a lagging backend can still see a block before the due time, so wait
  // one extra block past `ts` and retry a reverting call a few times before giving up.
  const waitUntil = async (ts) => { while ((await ethers.provider.getBlock("latest")).timestamp < ts + 13) await sleep(4000); };
  const withRetry = async (label, fn) => {
    for (let i = 1; i <= 6; i++) {
      try { return await fn(); }
      catch (e) {
        let reason = e.shortMessage || e.message;
        try { const err = proto.interface.parseError(e.data || e.info?.error?.data || "0x"); if (err) reason = `${err.name}(${err.args.map(String).join(",")})`; } catch {}
        console.log(`  ${label}: attempt ${i} reverted — ${reason}`);
        if (i === 6) throw e;
        await sleep(8000);
      }
    }
  };

  // 5. read-backs
  log("protocol", P);
  log("owner()", await proto.owner());
  log("WETH()", weth);
  log("MAX_FEE_BPS", (await proto.MAX_FEE_BPS()).toString());
  for (let i = 0; ; i++) { let t; try { t = await proto.feeTiers(i); } catch { break; } log(`feeTiers(${i}).feeBps`, t.feeBps.toString()); }
  log("supportedTokens(tUSDT)", await proto.supportedTokens(USDT));

  const recipient = ethers.Wallet.createRandom().address;
  const amt = ethers.parseUnits("25", 6);
  await (await usdt.approve(P, amt * 3n)).wait();

  // 1. instant send (Alaru's exact call shape)
  let c = code("ALR-inst");
  let tx = await proto["send(address,address,uint256,bytes32,uint256,uint256)"](USDT, recipient, amt, c, 0, maxFee(amt));
  let rc = await tx.wait();
  log("1 instant send tx", rc.hash);
  log("  recipient tUSDT", ethers.formatUnits(await usdt.balanceOf(recipient), 6));

  // 2. scheduled -> reject (recipient must be us to call reject; use a second scheduled transfer to self-controlled addr)
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  c = code("ALR-rej");
  tx = await proto["send(address,address,uint256,bytes32,uint256,uint256)"](USDT, me.address, amt, c, now + 3600, maxFee(amt));
  await tx.wait();
  const before = await usdt.balanceOf(me.address);
  rc = await (await proto.reject(me.address, c)).wait();
  log("2 reject-before-release tx", rc.hash);
  log("  refunded to sender", ethers.formatUnits((await usdt.balanceOf(me.address)) - before, 6));

  // 3. scheduled -> release after date (settle 1s ahead, then anyone releases)
  c = code("ALR-rel");
  // Settlement must still be in the future when the tx is MINED (a past date = instant delivery), so give
  // it ~10 Sepolia blocks of headroom.
  const due = (await ethers.provider.getBlock("latest")).timestamp + 120;
  await (await proto["send(address,address,uint256,bytes32,uint256,uint256)"](USDT, recipient, amt, c, due, maxFee(amt))).wait();
  log("3 isReleasable (before date)", await proto.isReleasable(me.address, recipient, c));
  await waitUntil(due);
  log("3 isReleasable (after date)", await proto.isReleasable(me.address, recipient, c));
  rc = await withRetry("release", async () => (await proto.release(me.address, recipient, c)).wait());
  log("3 release tx", rc.hash);
  log("  recipient tUSDT", ethers.formatUnits(await usdt.balanceOf(recipient), 6));
  log("  getTransfer.released", (await proto.getTransfer(me.address, recipient, c)).released);

  // 4. native to a non-payable contract -> release -> WETH delivered
  const Rej = await ethers.getContractFactory("RejectingRecipient");
  const rej = await Rej.deploy(); await rej.waitForDeployment();
  const R = await rej.getAddress();
  c = code("ALR-weth");
  const eth = ethers.parseEther("0.001");
  const due2 = (await ethers.provider.getBlock("latest")).timestamp + 120;
  await (await proto["sendNative(address,bytes32,uint256,uint256)"](R, c, due2, maxFee(eth), { value: eth })).wait();
  await waitUntil(due2);
  rc = await withRetry("release(non-payable)", async () => (await proto.release(me.address, R, c)).wait());
  log("4 release (non-payable) tx", rc.hash);
  const wrapped = rc.logs.some((l) => { try { return proto.interface.parseLog(l)?.name === "PayoutWrapped"; } catch { return false; } });
  log("  PayoutWrapped emitted", wrapped);
  log("  recipient WETH balance", ethers.formatEther(await new ethers.Contract(weth, IWETH, me).balanceOf(R)));
  log("  withdrawable(R, WETH)", (await proto.withdrawable(R, weth)).toString());

  console.log("\nREHEARSAL COMPLETE");
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
