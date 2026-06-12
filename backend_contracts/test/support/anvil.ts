// Anvil asset-chain lifecycle for tests.

import { foundryBin, start, waitForJsonRpc, type ManagedProcess } from "./process.js";

export const DEFAULT_MNEMONIC = "test test test test test test test test test test test junk";

export interface AnvilChain {
  readonly rpcUrl: string;
  stop(): Promise<void>;
}

export async function startAnvil({
  port = 8545,
  chainId = 23293,
  mnemonic = DEFAULT_MNEMONIC,
}: {
  port?: number;
  chainId?: number;
  mnemonic?: string;
} = {}): Promise<AnvilChain> {
  const proc: ManagedProcess = start("anvil", foundryBin("anvil"), [
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--chain-id",
    String(chainId),
    "--mnemonic",
    mnemonic,
    "--silent",
  ]);
  const rpcUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForJsonRpc(rpcUrl, { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
  } catch (err) {
    await proc.stop();
    throw err;
  }
  return { rpcUrl, stop: () => proc.stop() };
}
