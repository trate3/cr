// Shared measurement utilities: accumulate per-operation resource usage and
// persist a MeasurementResult. Measurement runs inside Hardhat (the connected
// `ethers`); pricing/report run separately against live RPCs.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ethers as standaloneEthers } from "ethers";

import { calldataProfile } from "./resources.js";
import type {
  BitcoinVsizeUsage,
  MeasuredOperation,
  MeasurementResult,
  Phase,
  SolanaFeeUsage,
  TargetChain,
} from "./types.js";

/** Load every measured environment for a target from `dir`, keyed by env ("local", ...). */
export function loadResultsByEnvFrom(
  dir: string,
  target: TargetChain,
): Map<string, MeasurementResult> {
  const out = new Map<string, MeasurementResult>();
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    return out;
  }
  const pattern = new RegExp(`^results-${target}(?:\\.([^.]+))?\\.json$`);
  for (const file of files) {
    const match = file.match(pattern);
    if (!match) continue;
    out.set(match[1] ?? "local", JSON.parse(readFileSync(join(dir, file), "utf8")));
  }
  return out;
}

const RESULTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "results");

/** Minimal shape of a Hardhat/ethers contract-call receipt we read gas from. */
interface GasReceipt {
  gasUsed: bigint;
}

export class MeasurementRecorder {
  private readonly operations: MeasuredOperation[] = [];

  constructor(
    readonly target: TargetChain,
    /** Settlement environment the backend gas was measured in (e.g. local, sapphire, arbitrum). */
    readonly env: string = "local",
    private readonly meta: Record<string, unknown> = {},
  ) {}

  /**
   * Record a backend EVM operation from its receipt. `to`/`data` build a
   * representative signed tx (with a dummy signature) so the OP Stack / Arbitrum
   * data-fee oracles can size the posted calldata without needing the raw signed tx.
   */
  backendOp(args: {
    phase: Phase;
    name: string;
    label: string;
    receipt: GasReceipt;
    to: string | null;
    data: string;
  }): void {
    const profile = calldataProfile(args.data);
    this.operations.push({
      phase: args.phase,
      name: args.name,
      label: args.label,
      settlement: "backend",
      usage: {
        kind: "evm-gas",
        gasUsed: args.receipt.gasUsed,
        signedTx: representativeSignedTx(args.to, args.data),
        calldataZeroBytes: profile.zeroBytes,
        calldataNonZeroBytes: profile.nonZeroBytes,
      },
    });
  }

  /** Record a source-chain transaction's resource usage (vsize / lamports / gas). */
  targetOp(args: {
    phase: Phase;
    name: string;
    label: string;
    usage: BitcoinVsizeUsage | SolanaFeeUsage | MeasuredOperation["usage"];
  }): void {
    this.operations.push({
      phase: args.phase,
      name: args.name,
      label: args.label,
      settlement: "target",
      usage: args.usage,
    });
  }

  result(): MeasurementResult {
    return {
      target: this.target,
      operations: this.operations,
      meta: { env: this.env, ...this.meta },
    };
  }

  write(): string {
    mkdirSync(RESULTS_DIR, { recursive: true });
    // Local gas keeps the canonical filename; native environments get a suffix so
    // the report can prefer their gas for the matching backend column.
    const suffix = this.env === "local" ? "" : `.${this.env}`;
    const path = join(RESULTS_DIR, `results-${this.target}${suffix}.json`);
    writeFileSync(path, serialize(this.result()));
    return path;
  }
}

/** Record a contract deployment's gas (init code as calldata for data-fee sizing). */
export async function recordDeploy(
  recorder: MeasurementRecorder,
  name: string,
  label: string,
  // Minimal Hardhat contract shape; kept loose to avoid a hardhat type dependency.
  contract: { deploymentTransaction(): any; waitForDeployment(): Promise<unknown> },
): Promise<void> {
  await contract.waitForDeployment();
  const tx = contract.deploymentTransaction();
  recorder.backendOp({
    phase: "setup",
    name,
    label,
    receipt: await tx.wait(),
    to: null,
    data: tx.data,
  });
}

/** Send a contract call and record its gas + calldata under the given phase. */
export async function recordCall(args: {
  recorder: MeasurementRecorder;
  phase: Phase;
  name: string;
  label: string;
  contract: any;
  method: string;
  args: unknown[];
  value?: bigint;
}): Promise<void> {
  const overrides = args.value === undefined ? {} : { value: args.value };
  const response = await args.contract[args.method](...args.args, overrides);
  args.recorder.backendOp({
    phase: args.phase,
    name: args.name,
    label: args.label,
    receipt: await response.wait(),
    to: await args.contract.getAddress(),
    data: args.contract.interface.encodeFunctionData(args.method, args.args),
  });
}

/** Build a type-2 signed tx with a dummy signature for calldata/data-fee sizing. */
export function representativeSignedTx(to: string | null, data: string): string {
  const tx = standaloneEthers.Transaction.from({
    type: 2,
    chainId: 1,
    nonce: 0,
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 20_000_000_000n,
    gasLimit: 1_000_000n,
    to,
    value: 0n,
    data,
    // Dummy signature: only the byte profile matters for L1 data-fee estimation.
    signature: {
      r: "0x" + "11".repeat(32),
      s: "0x" + "22".repeat(32),
      yParity: 0,
    },
  });
  return tx.serialized;
}

/** JSON with bigint support (serialized as decimal strings). */
export function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}

export { RESULTS_DIR };
