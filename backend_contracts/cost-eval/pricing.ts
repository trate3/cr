// Pure fee math. Each backend stack charges differently; the chain-specific work
// of *resolving* the extra fee (OP Stack L1 data fee, Arbitrum L1 gas component)
// lives in fetchers.ts. Here we only combine already-resolved inputs and convert
// to USD, so the arithmetic stays deterministic and unit-testable.

import { calldataProfile } from "./resources.js";
import type { BitcoinVsizeUsage, EvmGasUsage, SolanaFeeUsage } from "./types.js";

export type BackendStack = "eth-l1" | "op-stack" | "arbitrum" | "sapphire";

const WEI_PER_ETH = 1e18;
const LAMPORTS_PER_SOL = 1e9;
const SATS_PER_BTC = 1e8;
export const SOLANA_LAMPORTS_PER_SIGNATURE = 5000n;

/**
 * Fee inputs resolved per backend chain by the live fetchers:
 * - `eth-l1` / `sapphire`: `extraFeeWei` is 0; fee is purely `gasUsed * l2GasPriceWei`.
 *   (Sapphire applies its ~100 Gwei ROSE floor when reading the gas price.)
 * - `op-stack`: `extraFeeWei` is `GasPriceOracle.getL1Fee(signedTx)` - the L1 data
 *   fee, which is charged on top of L2 execution and is absent from `gasUsed`.
 * - `arbitrum`: `extraFeeWei` is the L1 calldata component from `NodeInterface`
 *   (`gasEstimateForL1 * l1BaseFee`), measured separately from L2 execution gas.
 */
export interface ResolvedBackendFee {
  stack: BackendStack;
  l2GasPriceWei: bigint;
  extraFeeWei: bigint;
}

export interface FeeBreakdownWei {
  executionFeeWei: bigint;
  dataFeeWei: bigint;
  totalFeeWei: bigint;
}

export function backendFeeWei(usage: EvmGasUsage, fee: ResolvedBackendFee): FeeBreakdownWei {
  const executionFeeWei = usage.gasUsed * fee.l2GasPriceWei;
  return {
    executionFeeWei,
    dataFeeWei: fee.extraFeeWei,
    totalFeeWei: executionFeeWei + fee.extraFeeWei,
  };
}

export function solanaFeeLamports(usage: SolanaFeeUsage): {
  baseLamports: bigint;
  priorityLamports: bigint;
  rentLamports: bigint;
  totalLamports: bigint;
} {
  const baseLamports = BigInt(usage.signatures) * SOLANA_LAMPORTS_PER_SIGNATURE;
  // Priority fee = ceil(computeUnitLimit * priceMicroLamports / 1e6).
  const micro = BigInt(usage.computeUnitLimit) * usage.computeUnitPriceMicroLamports;
  const priorityLamports = micro === 0n ? 0n : (micro + 999_999n) / 1_000_000n;
  return {
    baseLamports,
    priorityLamports,
    rentLamports: usage.rentLamports,
    totalLamports: baseLamports + priorityLamports + usage.rentLamports,
  };
}

export function bitcoinFeeSats(usage: BitcoinVsizeUsage, satPerVByte: number): bigint {
  return BigInt(Math.ceil(usage.vsize * satPerVByte));
}

// --- offline L1 data-fee estimates ---------------------------------------------
// Used when rendering from a static price snapshot. The live path (fetchers.ts)
// instead calls each chain's canonical oracle (OP Stack getL1Fee, Arbitrum
// NodeInterface), which is exact; these are documented approximations.

export interface EcotoneL1Params {
  l1BaseFeeWei: bigint;
  blobBaseFeeWei: bigint;
  baseFeeScalar: bigint;
  blobBaseFeeScalar: bigint;
}

/** OP Stack (Ecotone) L1 data fee from the posted signed-tx byte profile. */
export function opStackL1FeeWei(signedTx: string, p: EcotoneL1Params): bigint {
  const { zeroBytes, nonZeroBytes } = calldataProfile(signedTx);
  const tokens = BigInt(zeroBytes * 4 + nonZeroBytes * 16);
  const weightedGwei =
    16n * p.l1BaseFeeWei * p.baseFeeScalar + p.blobBaseFeeWei * p.blobBaseFeeScalar;
  return (tokens * weightedGwei) / (16n * 1_000_000n);
}

/** Arbitrum L1 component approximation: compressed calldata billed as L2 gas. */
export function arbitrumL1FeeWei(
  signedTx: string,
  l2GasPriceWei: bigint,
  gasPerByte = 16n,
): bigint {
  const { zeroBytes, nonZeroBytes } = calldataProfile(signedTx);
  return BigInt(zeroBytes + nonZeroBytes) * gasPerByte * l2GasPriceWei;
}

// --- token amount -> USD -------------------------------------------------------
// Fees are small relative to Number precision, so a scaled float is exact enough
// while keeping the inputs as bigint to avoid losing wei/lamport precision early.

function scaledToUsd(amount: bigint, unitsPerToken: number, usdPerToken: number): number {
  return (Number(amount) / unitsPerToken) * usdPerToken;
}

export function weiToUsd(wei: bigint, usdPerEth: number): number {
  return scaledToUsd(wei, WEI_PER_ETH, usdPerEth);
}

export function lamportsToUsd(lamports: bigint, usdPerSol: number): number {
  return scaledToUsd(lamports, LAMPORTS_PER_SOL, usdPerSol);
}

export function satsToUsd(sats: bigint, usdPerBtc: number): number {
  return scaledToUsd(sats, SATS_PER_BTC, usdPerBtc);
}
