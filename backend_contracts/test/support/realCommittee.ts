// Provisions the asset chain + bootstrap for real-committee suites and exposes
// the env vars RealSigningCommittee and the tests read. The committee node
// lifecycle lives in scripts/signing-committee.ts (RealSigningCommittee).

import { ethers } from "ethers";

import { DEFAULT_MNEMONIC, startAnvil, type AnvilChain } from "./anvil.js";
import { buildSigningCommittee, deployBootstrap } from "./committeeBootstrap.js";

export interface RealCommittee {
  readonly assetRpcUrl: string;
  stop(): Promise<void>;
}

/** True when a suite was asked to bring up its own local real committee. */
export function shouldProvisionRealCommittee(): boolean {
  return process.env.PROVISION_REAL_COMMITTEE === "1";
}

export async function provisionRealCommittee(): Promise<RealCommittee> {
  buildSigningCommittee();
  const mnemonic = process.env.COMMITTEE_MNEMONIC ?? DEFAULT_MNEMONIC;
  const memberCount = Number(process.env.SIGNING_COMMITTEE_SIZE ?? 3);
  const threshold = Math.floor((memberCount + 1) / 2);

  const anvil: AnvilChain = await startAnvil({ mnemonic });
  const deployerKey = ethers.Wallet.fromPhrase(mnemonic).privateKey;
  const deploymentPath = deployBootstrap({ rpcUrl: anvil.rpcUrl, deployerKey, threshold });

  process.env.ASSET_RPC_URL = anvil.rpcUrl;
  process.env.SIGNING_COMMITTEE_DEPLOYMENT_PATH = deploymentPath;
  process.env.SIGNING_COMMITTEE = "real";

  return { assetRpcUrl: anvil.rpcUrl, stop: () => anvil.stop() };
}
