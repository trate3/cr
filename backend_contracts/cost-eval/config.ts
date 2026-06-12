// Chain profiles for the cost evaluation. Backend chains are priced from their
// own RPC (live gas price + on-chain fee oracles); USD quotes come from Chainlink
// where a feed exists, with an explicit fallback for tokens that have none (ROSE).
//
// Everything here is overridable by environment variable so a run can target
// specific RPCs without editing the file.

import type { BackendStack } from "./pricing.js";
import type { TargetChain } from "./types.js";

// Addresses are lowercased so ethers accepts them without checksum validation.
/** OP Stack L1 fee oracle predeploy (same address on every OP Stack chain). */
export const OP_GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000f";
/** Arbitrum Nitro NodeInterface precompile (L1 gas component estimation). */
export const ARBITRUM_NODE_INTERFACE = "0x00000000000000000000000000000000000000c8";

export type UsdSource =
  | { kind: "chainlink"; feed: string; rpcEnv: string }
  | { kind: "coingecko"; id: string }
  | { kind: "static"; usd: number };

export interface BackendChain {
  id: string;
  label: string;
  stack: BackendStack;
  nativeToken: string;
  /** Env var holding the chain RPC URL used for gas price and fee oracles. */
  rpcEnv: string;
  /** USD quote for the chain's native gas token. */
  nativeUsd: UsdSource;
  /** Minimum effective gas price (e.g. Sapphire's ~100 Gwei ROSE floor). */
  minGasPriceWei?: bigint;
}

// Chainlink USD feeds on Ethereum mainnet, used to value the bridged assets and
// the ETH gas tokens. (L2s have their own ETH/USD feeds; we read ETH/USD from
// mainnet for all ETH-denominated chains to keep one source of truth.)
const ETH_USD_MAINNET = "0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419";
const BTC_USD_MAINNET = "0xf4030086522a5beea4988f8ca5b36dbc97bee88c";
const SOL_USD_MAINNET = "0x4ffc43a60e009b551865a93d232e33fce9f01507";

const ethUsd: UsdSource = {
  kind: "chainlink",
  feed: ETH_USD_MAINNET,
  rpcEnv: "ETH_MAINNET_RPC_URL",
};

export const BACKEND_CHAINS: BackendChain[] = [
  {
    id: "ethereum",
    label: "Ethereum L1",
    stack: "eth-l1",
    nativeToken: "ETH",
    rpcEnv: "BACKEND_ETHEREUM_RPC_URL",
    nativeUsd: ethUsd,
  },
  {
    id: "optimism",
    label: "Optimism",
    stack: "op-stack",
    nativeToken: "ETH",
    rpcEnv: "BACKEND_OPTIMISM_RPC_URL",
    nativeUsd: ethUsd,
  },
  {
    id: "base",
    label: "Base",
    stack: "op-stack",
    nativeToken: "ETH",
    rpcEnv: "BACKEND_BASE_RPC_URL",
    nativeUsd: ethUsd,
  },
  {
    id: "arbitrum",
    label: "Arbitrum One",
    stack: "arbitrum",
    nativeToken: "ETH",
    rpcEnv: "BACKEND_ARBITRUM_RPC_URL",
    nativeUsd: ethUsd,
  },
  {
    id: "sapphire",
    label: "Oasis Sapphire",
    stack: "sapphire",
    nativeToken: "ROSE",
    rpcEnv: "BACKEND_SAPPHIRE_RPC_URL",
    // No canonical Chainlink ROSE/USD feed on Ethereum mainnet - fall back to a
    // configured off-chain quote, tagged as non-Chainlink in the report.
    nativeUsd: { kind: "coingecko", id: "oasis-network" },
    minGasPriceWei: 100_000_000_000n, // 100 Gwei ROSE floor
  },
];

/** USD source for each bridged source asset. */
export const ASSET_USD: Record<TargetChain, UsdSource> = {
  ethereum: ethUsd,
  bitcoin: { kind: "chainlink", feed: BTC_USD_MAINNET, rpcEnv: "ETH_MAINNET_RPC_URL" },
  solana: { kind: "chainlink", feed: SOL_USD_MAINNET, rpcEnv: "ETH_MAINNET_RPC_URL" },
};

export interface TargetChainConfig {
  /** Env var holding the RPC used to read live fee rates for the source chain. */
  feeRpcEnv: string;
}

export const TARGET_CHAINS: Record<TargetChain, TargetChainConfig> = {
  ethereum: { feeRpcEnv: "ETH_MAINNET_RPC_URL" },
  bitcoin: { feeRpcEnv: "BITCOIN_RPC_URL" },
  solana: { feeRpcEnv: "SOLANA_RPC_URL" },
};

export function rpcUrl(env: string): string | undefined {
  return process.env[env];
}
