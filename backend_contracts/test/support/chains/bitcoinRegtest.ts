// Bitcoin Core regtest (Docker) lifecycle for the Bitcoin real-committee e2e.

import { spawnSync } from "node:child_process";

import { commandOnPath, waitFor } from "../process.js";

export function dockerAvailable(): boolean {
  return commandOnPath("docker");
}

export interface BitcoinRegtest {
  readonly rpcUrl: string;
  stop(): Promise<void>;
}

export async function startBitcoinRegtest(): Promise<BitcoinRegtest> {
  const container = process.env.BITCOIN_REGTEST_CONTAINER ?? "backend-contracts-bitcoin-regtest";
  const image = process.env.BITCOIN_IMAGE ?? "bitcoin/bitcoin:27.0";
  const user = process.env.BITCOIN_RPC_USER ?? "crossroads";
  const password = process.env.BITCOIN_RPC_PASSWORD ?? "crossroads";
  const port = Number(process.env.BITCOIN_RPC_PORT ?? 18443);

  docker(["rm", "-f", container], { allowFailure: true });
  const run = docker(
    [
      "run",
      "-d",
      "--name",
      container,
      "-p",
      `${port}:18443`,
      image,
      "-regtest=1",
      "-server=1",
      "-rpcbind=0.0.0.0",
      "-rpcallowip=0.0.0.0/0",
      `-rpcuser=${user}`,
      `-rpcpassword=${password}`,
      "-fallbackfee=0.0001",
      "-txindex=1",
    ],
    { allowFailure: true },
  );
  if (run.status !== 0) {
    throw new Error("bitcoind regtest container failed to start");
  }

  const auth = "Basic " + Buffer.from(`${user}:${password}`).toString("base64");
  try {
    await waitFor(
      "bitcoind regtest RPC",
      async () => {
        const resp = await fetch(`http://127.0.0.1:${port}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: auth },
          body: JSON.stringify({ jsonrpc: "1.0", id: 1, method: "getblockchaininfo", params: [] }),
        });
        return resp.ok;
      },
      { timeoutMs: 60_000, intervalMs: 500 },
    );
  } catch (err) {
    docker(["rm", "-f", container], { allowFailure: true });
    throw err;
  }

  return {
    rpcUrl: `http://${user}:${password}@127.0.0.1:${port}`,
    async stop() {
      docker(["rm", "-f", container], { allowFailure: true });
    },
  };
}

function docker(args: string[], { allowFailure = false }: { allowFailure?: boolean } = {}) {
  const result = spawnSync("docker", args, { stdio: "inherit" });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`docker ${args.join(" ")} failed`);
  }
  return result;
}
