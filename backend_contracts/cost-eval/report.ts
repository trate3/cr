// Render a USD cost report from the measured resource units and a price snapshot.
//
// Prices come from a JSON snapshot (PRICES_FILE) so a report is reproducible; the
// snapshot can be produced live with `snapshot-prices.ts` (Chainlink + on-chain
// fee rates) or hand-written. Backend ops are priced under every backend chain at
// once, so the report shows a column per settlement chain.
//
// Run: PRICES_FILE=cost-eval/prices.example.json npx hardhat run cost-eval/report.ts
//   (plain `node` works too - this script needs no chain connection.)

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadResultsByEnvFrom, RESULTS_DIR } from "./harness.js";
import type { BackendStack } from "./pricing.js";
import {
  arbitrumL1FeeWei,
  backendFeeWei,
  bitcoinFeeSats,
  lamportsToUsd,
  opStackL1FeeWei,
  satsToUsd,
  solanaFeeLamports,
  weiToUsd,
  type EcotoneL1Params,
} from "./pricing.js";
import type { EvmGasUsage, MeasurementResult, ResourceUsage, TargetChain } from "./types.js";

const TARGETS: TargetChain[] = ["ethereum", "bitcoin", "solana"];
const SOLANA_REPORT_CU_LIMIT = 200_000;

interface BackendPrice {
  id: string;
  label: string;
  stack: BackendStack;
  nativeToken: string;
  nativeUsd: number;
  nativeUsdFallback?: boolean;
  gasPriceWei: string;
  ecotone?: {
    l1BaseFeeWei: string;
    blobBaseFeeWei: string;
    baseFeeScalar: string;
    blobBaseFeeScalar: string;
  };
}

interface PriceSnapshot {
  label: string;
  /** When the prices were captured (ISO), shown in the report caption. */
  timestamp?: string;
  assetUsd: Record<TargetChain, number>;
  ethereumL1GasPriceWei: string;
  bitcoinSatPerVByte: number;
  solanaPriorityMicroLamports: string;
  backends: BackendPrice[];
}

const EVAL_PRICES_FILE = "cost-eval/prices.eval.json";
const EXAMPLE_PRICES_FILE = "cost-eval/prices.example.json";

// Read measurement results from a fixed directory when reproducing a committed
// eval (COST_EVAL_RESULTS_DIR); otherwise the live working directory.
const resultsDir = process.env.COST_EVAL_RESULTS_DIR ?? RESULTS_DIR;

/** PRICES_FILE if set; otherwise the committed eval snapshot; otherwise the example. */
function loadSnapshot(): { snapshot: PriceSnapshot; file: string; isExample: boolean } {
  const file =
    process.env.PRICES_FILE ??
    (existsSync(EVAL_PRICES_FILE) ? EVAL_PRICES_FILE : EXAMPLE_PRICES_FILE);
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as PriceSnapshot;
  return { snapshot, file, isExample: file === EXAMPLE_PRICES_FILE };
}

function gwei(wei: string | bigint): string {
  const value = Number(BigInt(wei)) / 1e9;
  return value >= 1 ? `${value.toFixed(2)} gwei` : `${value.toPrecision(2)} gwei`;
}

/** Caption: generation date, asset USD prices, and the gas/fee rates each cost uses. */
function renderPriceInputs(snapshot: PriceSnapshot): string {
  const rose = snapshot.backends.find((b) => b.nativeToken === "ROSE");
  // Fixed locale so the same snapshot renders identically on any machine.
  const usdAmount = (n: number) => n.toLocaleString("en-US");
  const assetLine = [
    `ETH $${usdAmount(snapshot.assetUsd.ethereum)}`,
    `BTC $${usdAmount(snapshot.assetUsd.bitcoin)}`,
    `SOL $${usdAmount(snapshot.assetUsd.solana)}`,
    rose ? `ROSE $${rose.nativeUsd} (non-Chainlink)` : "",
  ]
    .filter(Boolean)
    .join(" - ");

  const lines = [
    `### Price inputs`,
    "",
    `**Asset prices (USD):** ${assetLine}`,
    "",
    `**Backend gas prices:**`,
    "",
    `| Chain | Gas price | L1 base fee | Blob base fee |`,
    `| --- | ---: | ---: | ---: |`,
  ];
  for (const b of snapshot.backends) {
    const l1 = b.ecotone ? gwei(b.ecotone.l1BaseFeeWei) : "-";
    const blob = b.ecotone ? gwei(b.ecotone.blobBaseFeeWei) : "-";
    lines.push(`| ${b.label} | ${gwei(b.gasPriceWei)} | ${l1} | ${blob} |`);
  }
  lines.push(
    "",
    `**Source-chain fee rates:** Ethereum ${gwei(snapshot.ethereumL1GasPriceWei)} - ` +
      `Bitcoin ${snapshot.bitcoinSatPerVByte} sat/vB - ` +
      `Solana ${snapshot.solanaPriorityMicroLamports} ulamports/CU priority`,
    "",
  );
  return lines.join("\n");
}

function loadResultsByEnv(target: TargetChain): Map<string, MeasurementResult> {
  return loadResultsByEnvFrom(resultsDir, target);
}

// Rollup L1 components captured read-only at mainnet (chainId -> target -> op):
// OP Stack as a fee in wei (getL1Fee), Arbitrum as L2 gas (NodeInterface).
type ByOp = Record<string, Record<string, Record<string, string>>>;
interface RollupL1 {
  feesWei: ByOp;
  arbL1Gas: ByOp;
}
function loadRollupL1(): RollupL1 {
  try {
    const j = JSON.parse(
      readFileSync(join(resultsDir, "op-l1-fees.json"), "utf8"),
    ) as Partial<RollupL1>;
    return { feesWei: j.feesWei ?? {}, arbL1Gas: j.arbL1Gas ?? {} };
  } catch {
    return { feesWei: {}, arbL1Gas: {} };
  }
}

/** Backend chains whose execution gas must be measured natively; others use the local EVM. */
function envForStack(stack: BackendStack): string {
  if (stack === "sapphire") return "sapphire";
  return "local"; // Arbitrum execution gas is EVM-equivalent; its L1 component is captured separately
}

/**
 * Gas for an op on a given backend chain, preferring its native environment.
 * `native` is false when we fell back to local (vanilla-EVM) gas for a chain that
 * needs its own runtime (Arbitrum/Sapphire) - i.e. an under-estimate.
 */
function pickBackendGas(
  opName: string,
  chain: BackendPrice,
  byEnv: Map<string, MeasurementResult>,
): { usage: EvmGasUsage; native: boolean } | null {
  const find = (env: string): EvmGasUsage | null => {
    const op = byEnv
      .get(env)
      ?.operations.find((o) => o.settlement === "backend" && o.name === opName);
    return op && op.usage.kind === "evm-gas" ? op.usage : null;
  };
  const want = envForStack(chain.stack);
  const exact = find(want);
  if (exact) return { usage: exact, native: true };
  const local = find("local");
  if (!local) return null;
  return { usage: local, native: want === "local" };
}

interface FeeBreakdownUsd {
  executionUsd: number;
  l1DataUsd: number;
  totalUsd: number;
  /** L1 component came from an offline estimate, not the measured mainnet oracle. */
  l1Estimated: boolean;
}

/** True for rollups that post calldata to L1 and therefore carry a separate L1 data fee. */
function isRollup(stack: BackendStack): boolean {
  return stack === "op-stack" || stack === "arbitrum";
}

// `realL1FeeWei` is the L1 component captured read-only at mainnet (OP getL1Fee, or
// Arbitrum NodeInterface gas x l2GasPrice). Execution gas is the local EVM value
// (EVM-equivalent across L1/OP/Arbitrum). Falls back to an offline estimate, flagged.
function backendBreakdown(
  usage: EvmGasUsage,
  chain: BackendPrice,
  realL1FeeWei?: bigint,
): FeeBreakdownUsd {
  const gasUsed = BigInt(usage.gasUsed);
  const l2GasPriceWei = BigInt(chain.gasPriceWei);
  let extraFeeWei = 0n;
  let l1Estimated = false;
  if (isRollup(chain.stack)) {
    if (realL1FeeWei !== undefined) {
      extraFeeWei = realL1FeeWei;
    } else if (usage.signedTx) {
      extraFeeWei =
        chain.stack === "op-stack" && chain.ecotone
          ? opStackL1FeeWei(usage.signedTx, ecotoneParams(chain.ecotone))
          : arbitrumL1FeeWei(usage.signedTx, l2GasPriceWei);
      l1Estimated = true;
    }
  }
  const fee = backendFeeWei(
    { ...usage, gasUsed },
    { stack: chain.stack, l2GasPriceWei, extraFeeWei },
  );
  return {
    executionUsd: weiToUsd(fee.executionFeeWei, chain.nativeUsd),
    l1DataUsd: weiToUsd(fee.dataFeeWei, chain.nativeUsd),
    totalUsd: weiToUsd(fee.totalFeeWei, chain.nativeUsd),
    l1Estimated,
  };
}

function ecotoneParams(e: NonNullable<BackendPrice["ecotone"]>): EcotoneL1Params {
  return {
    l1BaseFeeWei: BigInt(e.l1BaseFeeWei),
    blobBaseFeeWei: BigInt(e.blobBaseFeeWei),
    baseFeeScalar: BigInt(e.baseFeeScalar),
    blobBaseFeeScalar: BigInt(e.blobBaseFeeScalar),
  };
}

function targetUsd(target: TargetChain, usage: ResourceUsage, snapshot: PriceSnapshot): number {
  switch (usage.kind) {
    case "evm-gas":
      return weiToUsd(
        BigInt(usage.gasUsed) * BigInt(snapshot.ethereumL1GasPriceWei),
        snapshot.assetUsd.ethereum,
      );
    case "bitcoin-vsize":
      return satsToUsd(
        bitcoinFeeSats(usage, snapshot.bitcoinSatPerVByte),
        snapshot.assetUsd.bitcoin,
      );
    case "solana-fee": {
      const fees = solanaFeeLamports({
        ...usage,
        rentLamports: BigInt(usage.rentLamports),
        computeUnitLimit: usage.signatures === 0 ? 0 : SOLANA_REPORT_CU_LIMIT,
        computeUnitPriceMicroLamports:
          usage.signatures === 0 ? 0n : BigInt(snapshot.solanaPriorityMicroLamports),
      });
      return lamportsToUsd(fees.totalLamports, snapshot.assetUsd.solana);
    }
  }
}

function unitLabel(usage: ResourceUsage): string {
  switch (usage.kind) {
    case "evm-gas":
      return `${usage.gasUsed} gas`;
    case "bitcoin-vsize":
      return `${usage.vsize} vB`;
    case "solana-fee":
      return usage.signatures === 0
        ? `${BigInt(usage.rentLamports)} lamports (rent)`
        : `${usage.signatures} sig`;
  }
}

function usd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(6)}`;
  if (n < 1) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

// Mainnet L1 component (wei) for an op/chain, if captured: OP getL1Fee directly,
// Arbitrum NodeInterface gas x the chain's L2 gas price.
function realExtraWei(
  rollupL1: RollupL1,
  target: string,
  chain: BackendPrice,
  opName: string,
): bigint | undefined {
  if (chain.stack === "op-stack") {
    const v = rollupL1.feesWei[chain.id]?.[target]?.[opName];
    return v === undefined ? undefined : BigInt(v);
  }
  if (chain.stack === "arbitrum") {
    const g = rollupL1.arbL1Gas[chain.id]?.[target]?.[opName];
    return g === undefined ? undefined : BigInt(g) * BigInt(chain.gasPriceWei);
  }
  return undefined;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// The recurring per-transfer operations the focused report is about.
const FOCUSED_OPS = [
  { name: "deposit.mint", label: "Prove deposit (mint)" },
  { name: "erc20Transfer", label: "ERC-20 token transfer" },
  { name: "lockWithdrawal", label: "Burn into spending balance" },
  { name: "finalizeWithdrawal", label: "Prove withdrawal (finalize)" },
];

/** Focused: native transfer vs Crossroads deposit/withdrawal cost on each asset chain. */
function renderAssetChainTable(
  byEnvByTarget: Map<string, MeasurementResult>[],
  snapshot: PriceSnapshot,
): string {
  const lines = [
    `## Asset-chain transaction cost (native vs Crossroads)`,
    "",
    `| Asset chain | Native transfer | Crossroads deposit | Crossroads withdrawal |`,
    `| --- | ---: | ---: | ---: |`,
  ];
  for (const byEnv of byEnvByTarget) {
    const local = byEnv.get("local")!;
    const find = (name: string) =>
      local.operations.find((o) => o.settlement === "target" && o.name === name);
    const cell = (name: string) => {
      const op = find(name);
      return op
        ? `${usd(targetUsd(local.target, op.usage, snapshot))} (${unitLabel(op.usage)})`
        : "-";
    };
    lines.push(
      `| ${capitalize(local.target)} | ${cell("native.transfer")} | ${cell("deposit.sourceTx")} | ${cell("withdrawal.sourceTx")} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Focused: the three recurring ops, total USD per backend chain, for one target. */
function renderFocusedBackend(
  byEnv: Map<string, MeasurementResult>,
  snapshot: PriceSnapshot,
  rollupL1: RollupL1,
): string {
  const local = byEnv.get("local")!;
  const lines = [
    `### ${capitalize(local.target)} bridge - backend cost per operation (USD)`,
    "",
    `| Operation | ${snapshot.backends.map((b) => b.label).join(" | ")} |`,
    `| --- | ${snapshot.backends.map(() => "---:").join(" | ")} |`,
  ];
  for (const fop of FOCUSED_OPS) {
    if (!local.operations.some((o) => o.settlement === "backend" && o.name === fop.name)) continue;
    const cells = snapshot.backends.map((b) => {
      const pick = pickBackendGas(fop.name, b, byEnv);
      if (!pick) return "n/a";
      const { totalUsd } = backendBreakdown(
        pick.usage,
        b,
        realExtraWei(rollupL1, local.target, b, fop.name),
      );
      return pick.native ? usd(totalUsd) : `~${usd(totalUsd)}`;
    });
    lines.push(`| ${fop.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  return lines.join("\n");
}

function renderTarget(
  byEnv: Map<string, MeasurementResult>,
  snapshot: PriceSnapshot,
  rollupL1: RollupL1,
): string {
  const local = byEnv.get("local")!;
  const backend = local.operations.filter((o) => o.settlement === "backend");
  const target = local.operations.filter((o) => o.settlement === "target");
  const lines: string[] = [`## ${local.target}`, ""];

  const realExtra = (chain: BackendPrice, opName: string) =>
    realExtraWei(rollupL1, local.target, chain, opName);

  // Backend settlement table: total USD per backend chain. A "~" prefix marks a
  // cell priced from vanilla-EVM gas because the chain's native run is absent.
  lines.push(`### Backend settlement cost (total USD)`, "");
  lines.push(`| Operation | Gas (local) | ${snapshot.backends.map((b) => b.label).join(" | ")} |`);
  lines.push(`| --- | ---: | ${snapshot.backends.map(() => "---:").join(" | ")} |`);
  for (const op of backend) {
    const cells = snapshot.backends.map((b) => {
      const pick = pickBackendGas(op.name, b, byEnv);
      if (!pick) return "n/a";
      const { totalUsd } = backendBreakdown(pick.usage, b, realExtra(b, op.name));
      return pick.native ? usd(totalUsd) : `~${usd(totalUsd)}`;
    });
    const gas = op.usage.kind === "evm-gas" ? op.usage.gasUsed : "";
    lines.push(`| ${op.label} | ${gas} | ${cells.join(" | ")} |`);
  }
  lines.push("");

  // L1 data fee broken out for the rollups (it dominates their total). Non-rollup
  // chains (Ethereum L1, Sapphire) have no separate L1 posting cost.
  const rollups = snapshot.backends.filter((b) => isRollup(b.stack));
  if (rollups.length > 0) {
    lines.push(`### ...of which L1 data fee (rollups only)`, "");
    lines.push(`| Operation | ${rollups.map((b) => b.label).join(" | ")} |`);
    lines.push(`| --- | ${rollups.map(() => "---:").join(" | ")} |`);
    for (const op of backend) {
      const cells = rollups.map((b) => {
        const pick = pickBackendGas(op.name, b, byEnv);
        if (!pick) return "n/a";
        const { l1DataUsd, l1Estimated } = backendBreakdown(pick.usage, b, realExtra(b, op.name));
        const cell = usd(l1DataUsd);
        return l1Estimated || !pick.native ? `~${cell}` : cell;
      });
      lines.push(`| ${op.label} | ${cells.join(" | ")} |`);
    }
    lines.push("");
  }

  // Source-chain table, with the native-vs-bridge overhead.
  const native = target.find((o) => o.phase === "native");
  lines.push(`### Source-chain (${local.target}) cost`, "");
  lines.push(`| Operation | Units | USD |`);
  lines.push(`| --- | ---: | ---: |`);
  for (const op of target) {
    lines.push(
      `| ${op.label} | ${unitLabel(op.usage)} | ${usd(targetUsd(local.target, op.usage, snapshot))} |`,
    );
  }
  if (native) {
    const nativeUsd = targetUsd(local.target, native.usage, snapshot);
    for (const op of target.filter((o) => o.phase === "deposit" || o.phase === "withdrawal")) {
      const overhead = targetUsd(local.target, op.usage, snapshot) - nativeUsd;
      lines.push(`| -> ${op.label} overhead vs native | | ${usd(overhead)} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export type ReportMode = "full" | "focused";

/**
 * Build the report markdown. Deterministic given the price snapshot and the
 * measured results, except for the `generatedDate` line (the only volatile part),
 * which is passed in so callers/tests can fix it. `focused` trims to the recurring
 * per-transfer ops plus the asset-chain native-vs-Crossroads comparison.
 */
export function generateReportString(generatedDate: string, mode: ReportMode = "full"): string {
  const { snapshot, file, isExample } = loadSnapshot();
  const byEnvByTarget = TARGETS.map((t) => loadResultsByEnv(t)).filter((m) => m.has("local"));
  if (byEnvByTarget.length === 0) {
    throw new Error("no results-*.json found; run the measure-* scripts first");
  }

  // Which native environments (sapphire/arbitrum) were actually measured anywhere.
  const measuredEnvs = new Set(byEnvByTarget.flatMap((m) => [...m.keys()]));
  const estimatedColumns = snapshot.backends
    .filter((b) => envForStack(b.stack) !== "local" && !measuredEnvs.has(envForStack(b.stack)))
    .map((b) => b.label);

  const rollupL1 = loadRollupL1();
  const rollupL1Exact =
    Object.keys(rollupL1.feesWei).length > 0 || Object.keys(rollupL1.arbL1Gas).length > 0;

  const fallbackTokens = snapshot.backends
    .filter((b) => b.nativeUsdFallback)
    .map((b) => b.nativeToken);
  const captured = snapshot.timestamp ? ` - prices captured ${snapshot.timestamp}` : "";
  const header = [
    `# Crossroads bridge cost report${mode === "focused" ? " (focused)" : ""}`,
    "",
    `Generated ${generatedDate} - snapshot: **${snapshot.label}**${captured}`,
    isExample
      ? `> Using illustrative example prices (${file}); set PRICES_FILE or commit prices.eval.json for real USD.`
      : `> Prices from ${file}.`,
    fallbackTokens.length > 0
      ? `> Non-Chainlink USD quote used for: ${fallbackTokens.join(", ")}.`
      : "",
    rollupL1Exact
      ? `> Rollup L1 data fees are exact, captured read-only at mainnet L1 conditions (OP getL1Fee, Arbitrum NodeInterface); execution gas is the EVM-equivalent local measurement.`
      : `> Rollup L1 data fees are offline estimates; run capture-rollup-l1.ts for exact mainnet values.`,
    estimatedColumns.length > 0
      ? `> \`~\` cells are vanilla-EVM under-estimates; run the native env to measure: ${estimatedColumns.join(", ")}.`
      : "",
    "",
    renderPriceInputs(snapshot),
  ];
  const body =
    mode === "focused"
      ? [
          renderAssetChainTable(byEnvByTarget, snapshot),
          `## Backend settlement cost per operation (USD)`,
          "",
          ...byEnvByTarget.map((m) => renderFocusedBackend(m, snapshot, rollupL1)),
        ].join("\n")
      : byEnvByTarget.map((m) => renderTarget(m, snapshot, rollupL1)).join("\n");
  return [...header, body].join("\n");
}

function main(): void {
  const mode: ReportMode = process.env.COST_EVAL_REPORT_MODE === "focused" ? "focused" : "full";
  const report = generateReportString(new Date().toISOString().slice(0, 10), mode);
  const outPath = join(resultsDir, mode === "focused" ? "report-focused.md" : "report.md");
  writeFileSync(outPath, report);
  console.log(report);
  console.log(`\nwrote ${outPath}`);
}

// Skip auto-run when imported by the reproducibility test.
if (!process.env.COST_EVAL_NO_AUTORUN) {
  main();
}
