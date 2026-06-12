// Solana local-validator lifecycle for tests.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandOnPath, start, waitForJsonRpc, type ManagedProcess } from "./process.js";

const VALIDATOR_BIN = process.env.SOLANA_TEST_VALIDATOR ?? "solana-test-validator";

export interface SolanaValidator {
  readonly rpcUrl: string;
  stop(): Promise<void>;
}

export function solanaValidatorAvailable(): boolean {
  return commandOnPath(VALIDATOR_BIN);
}

/** Boots a reset local validator on an isolated ledger and waits for health. */
export async function startSolanaValidator(): Promise<SolanaValidator> {
  const ledger = mkdtempSync(join(tmpdir(), "solana-ledger-"));
  const rpcPort = Number(process.env.SOLANA_RPC_PORT ?? 8899);
  const faucetPort = Number(process.env.SOLANA_FAUCET_PORT ?? 9900);
  const proc: ManagedProcess = start(VALIDATOR_BIN, VALIDATOR_BIN, [
    "--ledger",
    ledger,
    "--reset",
    "--rpc-port",
    String(rpcPort),
    "--faucet-port",
    String(faucetPort),
    "--quiet",
  ]);
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  try {
    await waitForJsonRpc(
      rpcUrl,
      { jsonrpc: "2.0", id: 1, method: "getHealth" },
      { timeoutMs: 60_000 },
    );
  } catch (err) {
    await proc.stop();
    rmSync(ledger, { recursive: true, force: true });
    throw err;
  }
  return {
    rpcUrl,
    async stop() {
      await proc.stop();
      rmSync(ledger, { recursive: true, force: true });
    },
  };
}
