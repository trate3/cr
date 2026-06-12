// Live fee/price resolution. Each function reads from a real chain (or price
// feed) and returns the inputs the pure pricing math consumes, alongside enough
// provenance (block, round id, source) to make a run reproducible after the fact.

import { ethers } from "ethers";

import {
  ARBITRUM_NODE_INTERFACE,
  OP_GAS_PRICE_ORACLE,
  rpcUrl,
  type BackendChain,
  type UsdSource,
} from "./config.js";
import type { ResolvedBackendFee } from "./pricing.js";
import type { EvmGasUsage } from "./types.js";

const AGGREGATOR_ABI = [
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
];
const OP_ORACLE_ABI = ["function getL1Fee(bytes _data) view returns (uint256)"];
const ARB_NODE_INTERFACE_ABI = [
  "function gasEstimateL1Component(address to, bool contractCreation, bytes data) returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
];

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

export interface UsdQuote {
  usd: number;
  source: string;
  /** True when the quote is not a Chainlink feed (e.g. ROSE), so the report can flag it. */
  fallback: boolean;
}

export async function resolveUsd(source: UsdSource): Promise<UsdQuote> {
  switch (source.kind) {
    case "static":
      return { usd: source.usd, source: "static", fallback: true };
    case "coingecko":
      return fetchCoingeckoUsd(source.id);
    case "chainlink": {
      const url = rpcUrl(source.rpcEnv);
      if (!url) {
        throw new Error(`Chainlink quote needs ${source.rpcEnv}`);
      }
      const provider = new ethers.JsonRpcProvider(url);
      const feed = new ethers.Contract(source.feed, AGGREGATOR_ABI, provider);
      // Public RPCs intermittently return empty eth_call data; retry a couple of times.
      const [decimals, round] = await withRetry(() =>
        Promise.all([feed.decimals(), feed.latestRoundData()]),
      );
      const usd = Number(ethers.formatUnits(round.answer, decimals));
      return { usd, source: `chainlink:${source.feed}@round${round.roundId}`, fallback: false };
    }
  }
}

async function fetchCoingeckoUsd(id: string): Promise<UsdQuote> {
  const res = await fetch(
    `https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`,
  );
  if (!res.ok) {
    throw new Error(`coingecko ${id} returned ${res.status}`);
  }
  const body = (await res.json()) as Record<string, { usd: number }>;
  const usd = body[id]?.usd;
  if (typeof usd !== "number") {
    throw new Error(`coingecko ${id} missing usd quote`);
  }
  return { usd, source: `coingecko:${id}`, fallback: true };
}

export interface BackendFeeContext {
  gasPriceWei: bigint;
  blockNumber: number;
}

export async function backendFeeContext(chain: BackendChain): Promise<BackendFeeContext> {
  const url = rpcUrl(chain.rpcEnv);
  if (!url) {
    throw new Error(`${chain.label} needs ${chain.rpcEnv}`);
  }
  const provider = new ethers.JsonRpcProvider(url);
  const [feeData, blockNumber] = await Promise.all([
    provider.getFeeData(),
    provider.getBlockNumber(),
  ]);
  let gasPriceWei = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
  if (chain.minGasPriceWei && gasPriceWei < chain.minGasPriceWei) {
    gasPriceWei = chain.minGasPriceWei;
  }
  return { gasPriceWei, blockNumber };
}

/**
 * Resolve the per-chain extra fee that is not captured by L2 execution gas:
 * OP Stack's L1 data fee (`getL1Fee`) and Arbitrum's L1 gas component
 * (`NodeInterface.gasEstimateL1Component`). `eth-l1` and `sapphire` have none.
 */
export async function resolveBackendFee(
  chain: BackendChain,
  usage: EvmGasUsage,
  ctx: BackendFeeContext,
): Promise<ResolvedBackendFee> {
  const base = { stack: chain.stack, l2GasPriceWei: ctx.gasPriceWei };
  if ((chain.stack === "op-stack" || chain.stack === "arbitrum") && !usage.signedTx) {
    throw new Error(`${chain.label} data fee needs the signed tx bytes for ${usage.kind}`);
  }
  const url = rpcUrl(chain.rpcEnv)!;
  const provider = new ethers.JsonRpcProvider(url);

  if (chain.stack === "op-stack") {
    const oracle = new ethers.Contract(OP_GAS_PRICE_ORACLE, OP_ORACLE_ABI, provider);
    const extraFeeWei: bigint = await oracle.getL1Fee(usage.signedTx!);
    return { ...base, extraFeeWei };
  }

  if (chain.stack === "arbitrum") {
    const tx = ethers.Transaction.from(usage.signedTx!);
    const nodeInterface = new ethers.Contract(
      ARBITRUM_NODE_INTERFACE,
      ARB_NODE_INTERFACE_ABI,
      provider,
    );
    const [gasForL1]: [bigint] = await nodeInterface.gasEstimateL1Component.staticCall(
      tx.to ?? ethers.ZeroAddress,
      tx.to === null,
      tx.data,
    );
    // Arbitrum bills the L1 component as additional L2 gas at the L2 gas price.
    return { ...base, extraFeeWei: gasForL1 * ctx.gasPriceWei };
  }

  return { ...base, extraFeeWei: 0n };
}

// --- source-chain fee rates ----------------------------------------------------

/** Bitcoin fee rate in sat/vByte from `estimatesmartfee`, falling back to mempool.space. */
export async function fetchBitcoinFeeRate(targetBlocks = 6): Promise<number> {
  const url = rpcUrl("BITCOIN_RPC_URL");
  if (url) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "1.0",
        id: "cost-eval",
        method: "estimatesmartfee",
        params: [targetBlocks],
      }),
    });
    const body = (await res.json()) as { result?: { feerate?: number } };
    const btcPerKvb = body.result?.feerate;
    if (typeof btcPerKvb === "number") {
      // BTC/kvB -> sat/vByte: btcPerKvb * 1e8 / 1000.
      return (btcPerKvb * 1e8) / 1000;
    }
  }
  const res = await fetch("https://mempool.space/api/v1/fees/recommended");
  const body = (await res.json()) as { halfHourFee?: number };
  if (typeof body.halfHourFee !== "number") {
    throw new Error("could not resolve a Bitcoin fee rate");
  }
  return body.halfHourFee;
}

/** Median recent prioritization fee (micro-lamports per CU) from the Solana RPC. */
export async function fetchSolanaPriorityFee(): Promise<bigint> {
  const url = rpcUrl("SOLANA_RPC_URL");
  if (!url) {
    return 0n;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getRecentPrioritizationFees",
      params: [[]],
    }),
  });
  const body = (await res.json()) as { result?: { prioritizationFee: number }[] };
  const fees = (body.result ?? []).map((f) => f.prioritizationFee).sort((a, b) => a - b);
  if (fees.length === 0) {
    return 0n;
  }
  return BigInt(fees[Math.floor(fees.length / 2)]);
}

/** Rent-exempt minimum (lamports) for an account of `bytes` size. */
export async function fetchSolanaRent(bytes: number): Promise<bigint> {
  const url = rpcUrl("SOLANA_RPC_URL");
  if (!url) {
    return 0n;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getMinimumBalanceForRentExemption",
      params: [bytes],
    }),
  });
  const body = (await res.json()) as { result?: number };
  return BigInt(body.result ?? 0);
}
