// Build a live price snapshot for report.ts: Chainlink USD quotes, on-chain gas
// prices, Bitcoin/Solana fee rates, and OP Stack Ecotone L1 parameters. Writes a
// JSON the deterministic reporter consumes, so the live data is captured once and
// the report stays reproducible.
//
// Run: npx hardhat run cost-eval/snapshot-prices.ts   (writes cost-eval/prices.json)

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ethers } from "ethers";

import {
  ASSET_USD,
  BACKEND_CHAINS,
  OP_GAS_PRICE_ORACLE,
  rpcUrl,
  type BackendChain,
} from "./config.js";
import {
  backendFeeContext,
  fetchBitcoinFeeRate,
  fetchSolanaPriorityFee,
  resolveUsd,
} from "./fetchers.js";

const L1_BLOCK_PREDEPLOY = "0x4200000000000000000000000000000000000015";
const GAS_PRICE_ORACLE_ABI = [
  "function baseFeeScalar() view returns (uint32)",
  "function blobBaseFeeScalar() view returns (uint32)",
];
const L1_BLOCK_ABI = [
  "function basefee() view returns (uint256)",
  "function blobBaseFee() view returns (uint256)",
];

async function ecotoneParams(chain: BackendChain) {
  const provider = new ethers.JsonRpcProvider(rpcUrl(chain.rpcEnv)!);
  const oracle = new ethers.Contract(OP_GAS_PRICE_ORACLE, GAS_PRICE_ORACLE_ABI, provider);
  const l1Block = new ethers.Contract(L1_BLOCK_PREDEPLOY, L1_BLOCK_ABI, provider);
  const [baseFeeScalar, blobBaseFeeScalar, l1BaseFeeWei, blobBaseFeeWei] = await Promise.all([
    oracle.baseFeeScalar(),
    oracle.blobBaseFeeScalar(),
    l1Block.basefee(),
    l1Block.blobBaseFee(),
  ]);
  return {
    l1BaseFeeWei: l1BaseFeeWei.toString(),
    blobBaseFeeWei: blobBaseFeeWei.toString(),
    baseFeeScalar: baseFeeScalar.toString(),
    blobBaseFeeScalar: blobBaseFeeScalar.toString(),
  };
}

async function backendSnapshot(chain: BackendChain) {
  const [ctx, native] = await Promise.all([backendFeeContext(chain), resolveUsd(chain.nativeUsd)]);
  return {
    id: chain.id,
    label: chain.label,
    stack: chain.stack,
    nativeToken: chain.nativeToken,
    nativeUsd: native.usd,
    nativeUsdFallback: native.fallback,
    nativeUsdSource: native.source,
    gasPriceWei: ctx.gasPriceWei.toString(),
    blockNumber: ctx.blockNumber,
    ecotone: chain.stack === "op-stack" ? await ecotoneParams(chain) : undefined,
  };
}

async function main(): Promise<void> {
  const [ethUsd, btcUsd, solUsd] = await Promise.all([
    resolveUsd(ASSET_USD.ethereum),
    resolveUsd(ASSET_USD.bitcoin),
    resolveUsd(ASSET_USD.solana),
  ]);
  const ethProvider = new ethers.JsonRpcProvider(rpcUrl("ETH_MAINNET_RPC_URL"));
  const [ethFeeData, satPerVByte, solPriority] = await Promise.all([
    ethProvider.getFeeData(),
    fetchBitcoinFeeRate(),
    fetchSolanaPriorityFee(),
  ]);

  const backends = [];
  for (const chain of BACKEND_CHAINS) {
    if (!rpcUrl(chain.rpcEnv)) {
      console.warn(`skipping ${chain.label}: ${chain.rpcEnv} not set`);
      continue;
    }
    try {
      backends.push(await backendSnapshot(chain));
    } catch (err) {
      console.warn(`skipping ${chain.label}: ${(err as Error).message}`);
    }
  }

  const snapshot = {
    label: `live snapshot (eth block ${await ethProvider.getBlockNumber()})`,
    timestamp: new Date().toISOString(),
    assetUsd: { ethereum: ethUsd.usd, bitcoin: btcUsd.usd, solana: solUsd.usd },
    assetUsdSources: { ethereum: ethUsd.source, bitcoin: btcUsd.source, solana: solUsd.source },
    ethereumL1GasPriceWei: (ethFeeData.maxFeePerGas ?? ethFeeData.gasPrice ?? 0n).toString(),
    bitcoinSatPerVByte: satPerVByte,
    solanaPriorityMicroLamports: solPriority.toString(),
    backends,
  };

  const outPath = join(dirname(fileURLToPath(import.meta.url)), "prices.json");
  writeFileSync(outPath, JSON.stringify(snapshot, null, 2));
  console.log(`wrote ${outPath}`);
}

await main();
