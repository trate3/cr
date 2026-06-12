// Kurtosis ethereum-package enclave lifecycle for the EVM proof-source chain.

import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { commandOnPath, waitForJsonRpc } from "../process.js";

const BACKEND_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ARGS_FILE = join(BACKEND_ROOT, "devnet/network_params.yaml");
// network_params.yaml pins port_publisher.el.public_port_start: 32000, so the
// EL RPC is deterministic at 32003.
const PUBLIC_RPC_URL = process.env.PUBLIC_RPC_URL ?? "http://127.0.0.1:32003";

export function kurtosisAvailable(): boolean {
  return commandOnPath("kurtosis");
}

export interface KurtosisChain {
  readonly publicRpcUrl: string;
  stop(): Promise<void>;
}

export async function startKurtosisEnclave(
  enclave = process.env.KURTOSIS_ENCLAVE ?? "crossroads-pub-devnet",
): Promise<KurtosisChain> {
  kurtosis(["enclave", "rm", "-f", enclave], { allowFailure: true });
  const launched = kurtosis(
    [
      "run",
      "github.com/ethpandaops/ethereum-package",
      "--args-file",
      ARGS_FILE,
      "--image-download",
      "always",
      "--enclave",
      enclave,
    ],
    { allowFailure: true },
  );
  if (launched.status !== 0) {
    kurtosis(["enclave", "rm", "-f", enclave], { allowFailure: true });
    throw new Error("kurtosis enclave launch failed");
  }
  await waitForJsonRpc(
    PUBLIC_RPC_URL,
    { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
    { timeoutMs: 180_000 },
  );
  return {
    publicRpcUrl: PUBLIC_RPC_URL,
    async stop() {
      kurtosis(["enclave", "rm", "-f", enclave], { allowFailure: true });
    },
  };
}

function kurtosis(args: string[], { allowFailure = false }: { allowFailure?: boolean } = {}) {
  const result = spawnSync("kurtosis", args, { stdio: "inherit" });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`kurtosis ${args.join(" ")} failed`);
  }
  return result;
}
