// One-command cost evaluation: measure every target locally, add native Sapphire
// gas if the localnet is reachable (:8545), capture exact rollup L1 fees from the
// mainnet oracles if their RPCs are set, then render the report.
//
// Run: npm run cost:all
//   - Sapphire column is native when the localnet is up, else a flagged estimate.
//   - Rollup (OP/Base/Arbitrum) L1 fees are exact when the mainnet RPCs are set.
//   - Set PRICES_FILE for live USD; otherwise the illustrative example is used.

import { execFileSync } from "node:child_process";

const TARGETS = ["evm", "bitcoin", "solana"] as const;
const SAPPHIRE_LOCALNET = "http://127.0.0.1:8545";
const SAPPHIRE_CHAIN_ID = "0x5afd";

function run(script: string, opts: { network?: string; env?: Record<string, string> } = {}): void {
  const args = ["hardhat", "run", `cost-eval/${script}`];
  if (opts.network) args.push("--network", opts.network);
  execFileSync("npx", args, { stdio: "inherit", env: { ...process.env, ...opts.env } });
}

async function sapphireLocalnetUp(): Promise<boolean> {
  try {
    const res = await fetch(SAPPHIRE_LOCALNET, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    return ((await res.json()) as { result?: string }).result === SAPPHIRE_CHAIN_ID;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  console.log("-> measuring on local EVM (Ethereum L1 / OP Stack baseline)");
  for (const t of TARGETS) run(`measure-${t}.ts`);

  if (await sapphireLocalnetUp()) {
    console.log("-> Sapphire localnet detected on :8545 - measuring native Sapphire gas");
    for (const t of TARGETS) {
      run(`measure-${t}.ts`, { network: "dev", env: { COST_EVAL_BACKEND_ENV: "sapphire" } });
    }
  } else {
    console.log(
      "- Sapphire localnet not on :8545 - its column falls back to a vanilla-EVM estimate.\n" +
        "  Start it: docker run -p8545:8545 ghcr.io/oasisprotocol/sapphire-localnet -test-mnemonic",
    );
  }

  if (process.env.BACKEND_OPTIMISM_RPC_URL || process.env.BACKEND_ARBITRUM_RPC_URL) {
    console.log("-> capturing exact rollup L1 fees from mainnet oracles");
    run("capture-rollup-l1.ts");
  } else {
    console.log(
      "- BACKEND_{OPTIMISM,BASE,ARBITRUM}_RPC_URL unset - rollup L1 fees are offline estimates.",
    );
  }

  console.log("-> rendering report (full + focused)\n");
  run("report.ts");
  run("report.ts", { env: { COST_EVAL_REPORT_MODE: "focused" } });
}

await main();
