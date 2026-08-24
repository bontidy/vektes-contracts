/**
 * Known Chainlink USD price-feed addresses, keyed by chainId.
 *
 * IMPORTANT: verify every address against the official registry before mainnet use:
 *   https://docs.chain.link/data-feeds/price-feeds/addresses
 *
 * `ethUsd` is used to price native ETH (registered under address(0)).
 * `tokens` maps a *feed key* to its USD aggregator; wire each to the actual token
 * address you whitelist. On chains/tokens without a public feed (e.g. $VEK on
 * testnet), deploy contracts/mocks/MockV3Aggregator.sol instead.
 */
const FEEDS = {
  // ── Ethereum Mainnet ──
  1: {
    name: "mainnet",
    ethUsd: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
    tokens: {
      USDC: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6",
      USDT: "0x3E7d1eAB13ad0104d2750B8863b489D65364e32D",
      DAI: "0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9",
    },
    // Stablecoins to auto-whitelist when SUPPORT_STABLES=1. `token` is the ERC-20
    // contract; `feed` its Chainlink USD aggregator; `heartbeat` the max answer age
    // (seconds) — USDC/USDT USD feeds publish on a 24h (86400s) heartbeat, so 90000s
    // (25h) leaves a small buffer to avoid false StalePrice reverts (CertiK VEK-08).
    // VERIFY all four addresses against docs.chain.link before mainnet use.
    stables: [
      {
        symbol: "USDC",
        token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        feed: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6",
        heartbeat: 90000,
      },
      {
        symbol: "USDT",
        token: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
        feed: "0x3E7d1eAB13ad0104d2750B8863b489D65364e32D",
        heartbeat: 90000,
      },
    ],
  },
  // ── Sepolia Testnet ──
  11155111: {
    name: "sepolia",
    ethUsd: "0x694AA1769357215DE4FAC081bf1f309aDC325306",
    tokens: {
      USDC: "0xA2F78ab2355fe2f984D808B5CeE7FD0A93D5270E",
      DAI: "0x14866185B1962B63C3Ea9E03Bc1da838bab34C19",
      BTC: "0x1b44F3514812d835EB1BDB0acB33d3fA3351Ee43",
    },
  },
};

function feedsForChain(chainId) {
  return FEEDS[Number(chainId)] || null;
}

module.exports = { FEEDS, feedsForChain };
