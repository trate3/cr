// Public-testnet committee bring-up (build, member keys, funding, bootstrap deploy)
// against an operator-provided external asset network. Needs real infrastructure
// (funded Hoodi key + Bitcoin testnet4 RPC), so only runs when creds are supplied.

import { buildSigningCommittee, deployBootstrap } from "./committeeBootstrap.js";
import { fundMembers, generateMemberKeys } from "./committeeKeys.js";

function assetNetwork(): { rpcUrl?: string; deployerKey?: string; bitcoinRpc?: string } {
  return {
    rpcUrl: process.env.ASSET_RPC_URL ?? process.env.HOODI_RPC_URL,
    deployerKey: process.env.DEPLOYER_PRIVATE_KEY ?? process.env.HOODI_PRIVATE_KEY,
    bitcoinRpc: process.env.BITCOIN_RPC_URL,
  };
}

/** True when the operator supplied the external credentials this path needs. */
export function publicTestnetCredsPresent(): boolean {
  const { rpcUrl, deployerKey, bitcoinRpc } = assetNetwork();
  return Boolean(rpcUrl && deployerKey && bitcoinRpc);
}

export async function provisionPublicTestnetCommittee(): Promise<void> {
  const { rpcUrl, deployerKey } = assetNetwork();
  if (!rpcUrl || !deployerKey) {
    throw new Error("ASSET_RPC_URL/HOODI_RPC_URL and a deployer key are required");
  }
  const memberCount = Number(process.env.SIGNING_COMMITTEE_SIZE ?? 3);
  const threshold = Math.floor((memberCount + 1) / 2);

  buildSigningCommittee();

  let memberKeys: string[];
  if (process.env.COMMITTEE_MEMBER_PRIVATE_KEYS) {
    memberKeys = process.env.COMMITTEE_MEMBER_PRIVATE_KEYS.split(",").map((k) => k.trim());
  } else if (process.env.CROSSROADS_ENV_FILE) {
    memberKeys = generateMemberKeys(process.env.CROSSROADS_ENV_FILE, memberCount);
    process.env.COMMITTEE_MEMBER_PRIVATE_KEYS = memberKeys.join(",");
  } else {
    throw new Error("set COMMITTEE_MEMBER_PRIVATE_KEYS or CROSSROADS_ENV_FILE");
  }

  await fundMembers({ rpcUrl, funderKey: deployerKey, memberKeys });
  const deploymentPath = deployBootstrap({ rpcUrl, deployerKey, threshold });

  process.env.ASSET_RPC_URL = rpcUrl;
  process.env.SIGNING_COMMITTEE_DEPLOYMENT_PATH = deploymentPath;
  process.env.SIGNING_COMMITTEE = "real";
}
