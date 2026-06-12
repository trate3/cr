// Shared types for the bridge cost-evaluation harness.
//
// The harness separates two concerns deliberately: measurement records the
// deterministic *resource units* an operation consumes (EVM gas, Bitcoin vsize,
// Solana lamports), and pricing converts those units to USD under live,
// chain-specific fee models. Units are reproducible; prices are a market snapshot.

export type TargetChain = "ethereum" | "bitcoin" | "solana";

export type Phase = "setup" | "deposit" | "transfer" | "withdrawal" | "native";

/** Where an operation settles: a backend EVM chain, or the target chain itself. */
export type Settlement = "backend" | "target";

export interface EvmGasUsage {
  kind: "evm-gas";
  gasUsed: bigint;
  /** Full serialized signed tx, required by L1 data-fee models (OP Stack, Arbitrum). */
  signedTx?: string;
  calldataZeroBytes: number;
  calldataNonZeroBytes: number;
}

export interface BitcoinVsizeUsage {
  kind: "bitcoin-vsize";
  vsize: number;
  weight: number;
  totalSize: number;
  strippedSize: number;
}

export interface SolanaFeeUsage {
  kind: "solana-fee";
  signatures: number;
  computeUnitLimit: number;
  computeUnitPriceMicroLamports: bigint;
  /** One-time account-creation rent (e.g. durable nonce account), else 0n. */
  rentLamports: bigint;
}

export type ResourceUsage = EvmGasUsage | BitcoinVsizeUsage | SolanaFeeUsage;

export interface MeasuredOperation {
  phase: Phase;
  /** Stable identifier, e.g. "deposit.mint" or "withdrawal.sourceTx". */
  name: string;
  label: string;
  settlement: Settlement;
  usage: ResourceUsage;
}

export interface MeasurementResult {
  target: TargetChain;
  operations: MeasuredOperation[];
  /** Free-form provenance: block heights, proof depth, harness mode, etc. */
  meta: Record<string, unknown>;
}
