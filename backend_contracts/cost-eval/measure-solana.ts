// Measure Solana bridge resource usage on a local Hardhat EVM (backend gas) plus
// the Solana-side transaction fees. Solana fees are analytic (5000 lamports per
// signature + optional priority fee); the durable-nonce account's rent is a
// one-time, recoverable deposit recorded under setup.
//
// Run: npx hardhat run cost-eval/measure-solana.ts

import { network } from "hardhat";

import { BACKEND_ENV } from "./env.js";
import { MeasurementRecorder, recordCall, recordDeploy } from "./harness.js";
import { depositMessage, pk, signV0, solanaProof, withdrawalMessage } from "./solana-tx.js";
import type { SolanaFeeUsage } from "./types.js";

const { ethers } = await network.connect();

// Rent-exempt minimum for an 80-byte durable nonce account (overridable from the
// live RPC at report time); locked, not spent, so flagged as recoverable.
const NONCE_RENT_LAMPORTS = 1_447_680n;

function singleSigTx(): SolanaFeeUsage {
  return {
    kind: "solana-fee",
    signatures: 1,
    computeUnitLimit: 0,
    computeUnitPriceMicroLamports: 0n,
    rentLamports: 0n,
  };
}

async function main(): Promise<void> {
  const recorder = new MeasurementRecorder("solana", BACKEND_ENV, {
    nonceRentLamports: NONCE_RENT_LAMPORTS.toString(),
    nonceRentRecoverable: true,
  });
  const signers = await ethers.getSigners();
  const owner = signers[0];
  const prover = signers[1] ?? signers[0]; // a one-account testnet network reuses owner

  const depositor = pk(0x51);
  const primary = pk(0x52);
  const recipient = pk(0x53);
  const nonceAccount = pk(0x54);
  const nonce = pk(0x55);

  // --- setup ---
  // Explicit deploy gas limit: Sapphire's confidential runtime makes eth_estimateGas
  // under-shoot large deploys; the cap doesn't affect measured gasUsed.
  const deployOpts = { gasLimit: 15_000_000 };

  const SolanaLib = await ethers.getContractFactory("SolanaTransactionLib");
  const solanaLib = await SolanaLib.deploy(deployOpts);
  await recordDeploy(
    recorder,
    "deploy.transactionLib",
    "Deploy Solana transaction library",
    solanaLib,
  );

  const Oracle = await ethers.getContractFactory("SolanaBridgeOracle", {
    libraries: { SolanaTransactionLib: await solanaLib.getAddress() },
  });
  const oracle = await Oracle.deploy([], 0, deployOpts);
  await recordDeploy(recorder, "deploy.bridgeOracle", "Deploy Solana bridge oracle", oracle);

  const Asset = await ethers.getContractFactory("CrossroadsAssetContract");
  const asset = await Asset.deploy(
    "Crossroads Wrapped SOL",
    "cWSOL",
    await oracle.getAddress(),
    2,
    1000,
    deployOpts,
  );
  await recordDeploy(recorder, "deploy.asset", "Deploy asset contract", asset);

  await recordCall({
    recorder,
    phase: "setup",
    name: "setDurableNonce",
    label: "Configure durable nonce",
    contract: oracle,
    method: "setDurableNonce",
    args: [primary, nonceAccount, nonce],
  });
  await recordCall({
    recorder,
    phase: "setup",
    name: "registerEncumberedAccount",
    label: "Register encumbered account",
    contract: asset,
    method: "registerEncumberedAccount",
    args: [primary],
  });

  recorder.targetOp({
    phase: "setup",
    name: "durableNonce.rent",
    label: "Durable nonce account rent (one-time, recoverable)",
    usage: { ...singleSigTx(), signatures: 0, rentLamports: NONCE_RENT_LAMPORTS },
  });

  // --- deposit ---
  const depositSigned = signV0(depositMessage(owner.address, depositor, primary, 500_000n), 0xb0);
  await recordCall({
    recorder,
    phase: "deposit",
    name: "submitFinalized",
    label: "Report finalized tx to oracle",
    contract: oracle,
    method: "submitFinalizedTransactionBytes",
    args: [depositSigned, []],
  });
  await recordCall({
    recorder,
    phase: "deposit",
    name: "deposit.mint",
    label: "Prove + mint on backend",
    contract: asset,
    method: "deposit",
    args: [depositSigned, solanaProof(depositSigned)],
  });
  recorder.targetOp({
    phase: "deposit",
    name: "deposit.sourceTx",
    label: "Solana deposit tx (transfer + memo)",
    usage: singleSigTx(),
  });

  // --- withdrawal ---
  await recordCall({
    recorder,
    phase: "withdrawal",
    name: "lockWithdrawal",
    label: "Lock spending balance (burn)",
    contract: asset,
    method: "lockWithdrawal",
    args: [300_000n, primary],
    value: 1000n,
  });

  const withdrawalSigned = signV0(
    withdrawalMessage({
      spender: owner.address,
      primary,
      nonceAccount,
      recipient,
      nonce,
      amount: 125_000n,
    }),
    0xc0,
  );
  await recordCall({
    recorder,
    phase: "withdrawal",
    name: "submitFinalized",
    label: "Report finalized tx to oracle",
    contract: oracle,
    method: "submitFinalizedTransactionBytes",
    args: [withdrawalSigned, []],
  });
  await recordCall({
    recorder,
    phase: "withdrawal",
    name: "finalizeWithdrawal",
    label: "Prove withdrawal on backend",
    contract: asset.connect(prover),
    method: "finalizeWithdrawal",
    args: [withdrawalSigned, solanaProof(withdrawalSigned), primary],
  });
  recorder.targetOp({
    phase: "withdrawal",
    name: "withdrawal.sourceTx",
    label: "Solana withdrawal tx (advance nonce + transfer + memo)",
    usage: singleSigTx(),
  });

  // --- native baseline ---
  recorder.targetOp({
    phase: "native",
    name: "native.transfer",
    label: "Plain SOL transfer (no bridge binding)",
    usage: singleSigTx(),
  });

  const path = recorder.write();
  console.log(`wrote ${path} (${recorder.result().operations.length} operations)`);
}

await main();
