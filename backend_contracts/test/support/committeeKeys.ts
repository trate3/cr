// Committee member key generation and gas funding. Public-testnet path only,
// where one operator stands up the whole committee; in production each member
// generates their own key.

import { appendFileSync, existsSync, readFileSync } from "node:fs";

import { ethers } from "ethers";

const KEYS_VAR = "COMMITTEE_MEMBER_PRIVATE_KEYS";

/** Returns `count` independent member keys, generating+appending to `envFile`
 * on first run and reusing them afterward (idempotent). */
export function generateMemberKeys(envFile: string, count = 3): string[] {
  if (!existsSync(envFile)) {
    throw new Error(`env file ${envFile} does not exist; create it before running`);
  }
  const match = readFileSync(envFile, "utf8").match(new RegExp(`^export ${KEYS_VAR}=(.+)$`, "m"));
  if (match) {
    return match[1].split(",").map((key) => key.trim());
  }
  const keys = Array.from({ length: count }, () => ethers.Wallet.createRandom().privateKey);
  appendFileSync(
    envFile,
    `\n# Independent keypairs for committee members (one per member).\n` +
      `export ${KEYS_VAR}=${keys.join(",")}\n`,
  );
  return keys;
}

/** Tops each member's gas balance up to `targetEth`, paying from `funderKey`. */
export async function fundMembers({
  rpcUrl,
  funderKey,
  memberKeys,
  targetEth = "0.05",
}: {
  rpcUrl: string;
  funderKey: string;
  memberKeys: string[];
  targetEth?: string;
}): Promise<void> {
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const funder = new ethers.Wallet(funderKey, provider);
  const target = ethers.parseEther(targetEth);
  for (const key of memberKeys.map((k) => k.trim()).filter(Boolean)) {
    const address = new ethers.Wallet(key).address;
    const balance = await provider.getBalance(address);
    if (balance >= target) continue;
    const tx = await funder.sendTransaction({ to: address, value: target - balance });
    await tx.wait();
  }
}
