// Capture each rollup's exact L1 data component per operation, read-only, at
// MAINNET conditions (no funding, no testnet L1 contamination). The chains apply
// their own tx compression (OP Stack FastLZ via getL1Fee, Arbitrum brotli via
// NodeInterface) using the current mainnet L1 base fee, which is the part that
// can't be faithfully reimplemented offline (the Ecotone byte-count estimate
// overshoots ~3-4x on Fjord). Writes results/op-l1-fees.json:
//   { feesWei:  { "<opChainId>":  { "<target>": { "<op>": "<weiString>" } } },
//     arbL1Gas: { "<arbChainId>": { "<target>": { "<op>": "<gasString>" } } } }
//
// Run: npx hardhat run cost-eval/capture-rollup-l1.ts
//   needs OP/Base mainnet RPCs and BACKEND_ARBITRUM_RPC_URL = Arbitrum One (mainnet).

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { ethers } from "ethers";

import { ARBITRUM_NODE_INTERFACE, BACKEND_CHAINS, OP_GAS_PRICE_ORACLE, rpcUrl } from "./config.js";
import { loadResultsByEnvFrom, RESULTS_DIR } from "./harness.js";
import type { TargetChain } from "./types.js";

const TARGETS: TargetChain[] = ["ethereum", "bitcoin", "solana"];
const OP_ORACLE_ABI = ["function getL1Fee(bytes _data) view returns (uint256)"];
const ARB_NODE_INTERFACE_ABI = [
  "function gasEstimateL1Component(address to, bool contractCreation, bytes data) returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
];
const dir = process.env.COST_EVAL_RESULTS_DIR ?? RESULTS_DIR;

function backendOps(target: TargetChain) {
  const local = loadResultsByEnvFrom(dir, target).get("local");
  return (local?.operations ?? []).filter(
    (o) => o.settlement === "backend" && o.usage.kind === "evm-gas" && o.usage.signedTx,
  );
}

async function captureOpStack(url: string, target: TargetChain): Promise<Record<string, string>> {
  const oracle = new ethers.Contract(
    OP_GAS_PRICE_ORACLE,
    OP_ORACLE_ABI,
    new ethers.JsonRpcProvider(url),
  );
  const out: Record<string, string> = {};
  for (const op of backendOps(target)) {
    out[op.name] = (await oracle.getL1Fee((op.usage as { signedTx: string }).signedTx)).toString();
  }
  return out;
}

async function captureArbitrum(url: string, target: TargetChain): Promise<Record<string, string>> {
  const ni = new ethers.Contract(
    ARBITRUM_NODE_INTERFACE,
    ARB_NODE_INTERFACE_ABI,
    new ethers.JsonRpcProvider(url),
  );
  const out: Record<string, string> = {};
  for (const op of backendOps(target)) {
    const tx = ethers.Transaction.from((op.usage as { signedTx: string }).signedTx);
    const [gasForL1] = await ni.gasEstimateL1Component.staticCall(
      tx.to ?? ethers.ZeroAddress,
      tx.to === null,
      tx.data,
    );
    out[op.name] = gasForL1.toString();
  }
  return out;
}

async function main(): Promise<void> {
  const feesWei: Record<string, Record<string, Record<string, string>>> = {};
  const arbL1Gas: Record<string, Record<string, Record<string, string>>> = {};
  for (const chain of BACKEND_CHAINS) {
    if (chain.stack !== "op-stack" && chain.stack !== "arbitrum") continue;
    const url = rpcUrl(chain.rpcEnv);
    if (!url) {
      console.warn(`skipping ${chain.label}: ${chain.rpcEnv} not set`);
      continue;
    }
    const bucket = chain.stack === "op-stack" ? feesWei : arbL1Gas;
    bucket[chain.id] = {};
    for (const target of TARGETS) {
      bucket[chain.id][target] =
        chain.stack === "op-stack"
          ? await captureOpStack(url, target)
          : await captureArbitrum(url, target);
      console.log(
        `${chain.label} / ${target}: captured ${Object.keys(bucket[chain.id][target]).length} L1 components`,
      );
    }
  }
  const path = join(dir, "op-l1-fees.json");
  writeFileSync(
    path,
    JSON.stringify(
      { capturedAt: new Date().toISOString().slice(0, 10), feesWei, arbL1Gas },
      null,
      2,
    ),
  );
  console.log(`wrote ${path}`);
}

await main();
