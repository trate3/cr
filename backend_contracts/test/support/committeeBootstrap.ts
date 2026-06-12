// Build + deploy of the signing-committee bootstrap contracts for tests.

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ethers } from "ethers";

import { cargoBin, foundryBin } from "./process.js";

const SIGNING_COMMITTEE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../signing_committee",
);

/** `cargo build` so the committee binary RealSigningCommittee spawns exists. */
export function buildSigningCommittee(): void {
  const result = spawnSync(cargoBin(), ["build"], {
    cwd: SIGNING_COMMITTEE_ROOT,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error("cargo build failed for the signing committee");
  }
}

/**
 * Runs the Foundry E2EDeploy script and returns the written deployment JSON path.
 * It lives under signing_committee/tmp since foundry.toml only allows fs writes there.
 */
export function deployBootstrap({
  rpcUrl,
  deployerKey,
  threshold,
}: {
  rpcUrl: string;
  deployerKey: string;
  threshold: number;
}): string {
  const tmpDir = join(SIGNING_COMMITTEE_ROOT, "tmp");
  mkdirSync(tmpDir, { recursive: true });
  const deploymentPath = join(tmpDir, `real-committee-bootstrap-${process.pid}.json`);
  const deployerAddress = new ethers.Wallet(deployerKey).address;
  const result = spawnSync(
    foundryBin("forge"),
    [
      "script",
      "script/E2EDeploy.s.sol:E2EDeploy",
      "--rpc-url",
      rpcUrl,
      "--broadcast",
      "--private-key",
      deployerKey,
      "-q",
    ],
    {
      cwd: SIGNING_COMMITTEE_ROOT,
      stdio: "inherit",
      env: {
        ...process.env,
        DEPLOYER_ADDRESS: deployerAddress,
        COMMITTEE_THRESHOLD: String(threshold),
        DEPLOYMENT_PATH: deploymentPath,
      },
    },
  );
  if (result.status !== 0) {
    throw new Error("forge bootstrap deploy failed");
  }
  return deploymentPath;
}
