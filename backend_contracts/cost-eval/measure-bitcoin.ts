// Measure Bitcoin bridge resource usage on a local Hardhat EVM (backend gas) plus
// the Bitcoin-side transaction sizes. Backend prove/finalize gas is dominated by
// Merkle-proof depth, so the proof is synthesized at a configurable depth to
// reflect a real mainnet block (~2-4k txs => depth ~12) rather than a single-tx block.
//
// Run: npx hardhat run cost-eval/measure-bitcoin.ts

import { ethers as ethersPkg } from "ethers";
import { network } from "hardhat";

import {
  accountId,
  blockHeaderWithMerkleRoot,
  concat,
  dsha,
  hash160,
  opReturnAddress,
  output,
  p2wpkh,
  reverseHex,
  segwitTx,
  stripWitness,
  input as txInput,
  witnessTx,
} from "../scripts/bitcoin/tx-helpers.js";
import { BACKEND_ENV } from "./env.js";
import { MeasurementRecorder, recordCall, recordDeploy } from "./harness.js";
import { bitcoinTxSizes } from "./resources.js";

const { ethers } = await network.connect();

const MERKLE_DEPTH = Number(process.env.COST_EVAL_BTC_MERKLE_DEPTH ?? 12);
// Representative 72-byte DER signature + 33-byte compressed pubkey P2WPKH witness.
const DUMMY_SIG = "0x" + "30".repeat(72);
const DEPOSITOR_PUBKEY = "0x02" + "11".repeat(32);
const DEPOSITOR_HASH = hash160(DEPOSITOR_PUBKEY);

/** Inclusion proof whose Merkle path is `depth` levels deep (txIndex 0 = always left). */
function syntheticDepthProof(rawTx: string, blockHeight: number, depth: number) {
  let node = dsha(stripWitness(rawTx));
  const siblings: string[] = [];
  for (let i = 0; i < depth; i++) {
    const sibling = dsha("0x" + (i + 1).toString(16).padStart(2, "0").repeat(32));
    siblings.push(sibling);
    node = dsha(concat([node, sibling]));
  }
  const header = blockHeaderWithMerkleRoot(node);
  const proof = ethers.AbiCoder.defaultAbiCoder().encode(
    ["tuple(uint256 blockHeight, bytes blockHeader, bytes32[] merkleProof, uint256 txIndex)"],
    [{ blockHeight, blockHeader: header, merkleProof: siblings, txIndex: 0 }],
  );
  return { proof, blockHash: dsha(header) };
}

function depositTx(sender: string, encHash: string, amount: bigint, change: bigint): string {
  return segwitTx(
    [txInput("0x" + "a1".repeat(32), 0)],
    [
      output(0n, opReturnAddress(sender)),
      output(amount, p2wpkh(encHash)),
      output(change, p2wpkh(DEPOSITOR_HASH)),
    ],
    [[DUMMY_SIG, DEPOSITOR_PUBKEY]],
  );
}

function nativeTransferTx(amount: bigint, change: bigint): string {
  return segwitTx(
    [txInput("0x" + "a1".repeat(32), 0)],
    [output(amount, p2wpkh("0x" + "33".repeat(20))), output(change, p2wpkh(DEPOSITOR_HASH))],
    [[DUMMY_SIG, DEPOSITOR_PUBKEY]],
  );
}

async function main(): Promise<void> {
  const recorder = new MeasurementRecorder("bitcoin", BACKEND_ENV, { merkleDepth: MERKLE_DEPTH });
  const signers = await ethers.getSigners();
  const owner = signers[0];
  const prover = signers[1] ?? signers[0]; // a one-account testnet network reuses owner

  // --- setup ---
  // Explicit deploy gas limit: Sapphire's confidential runtime makes eth_estimateGas
  // under-shoot large deploys; the cap doesn't affect measured gasUsed.
  const deployOpts = { gasLimit: 15_000_000 };

  const BlockHashOracle = await ethers.getContractFactory("TrivialBitcoinBlockHashOracle");
  const blockHashOracle = await BlockHashOracle.deploy(deployOpts);
  await recordDeploy(
    recorder,
    "deploy.blockHashOracle",
    "Deploy block-hash oracle",
    blockHashOracle,
  );

  const BridgeOracle = await ethers.getContractFactory("BitcoinBridgeOracle");
  const bridgeOracle = await BridgeOracle.deploy(await blockHashOracle.getAddress(), deployOpts);
  await recordDeploy(recorder, "deploy.bridgeOracle", "Deploy Bitcoin bridge oracle", bridgeOracle);

  const Asset = await ethers.getContractFactory("CrossroadsAssetContract");
  const asset = await Asset.deploy(
    "Crossroads Wrapped BTC",
    "cWBTC",
    await bridgeOracle.getAddress(),
    1,
    1000,
    deployOpts,
  );
  await recordDeploy(recorder, "deploy.asset", "Deploy asset contract", asset);

  // Fixed key so the encumbered account is deterministic and the measurement
  // (signed-tx bytes, proof, gas) reproduces run to run.
  const encWallet = new ethersPkg.Wallet("0x" + "11".repeat(32));
  const encPubkey = ethers.SigningKey.computePublicKey(encWallet.privateKey, true);
  const encHash = hash160(encPubkey);
  const encAccount = accountId(encHash);
  await recordCall({
    recorder,
    phase: "setup",
    name: "registerEncumberedAccount",
    label: "Register encumbered account",
    contract: asset,
    method: "registerEncumberedAccount",
    args: [encAccount],
  });

  let height = 100;
  const proofFor = async (rawTx: string) => {
    const { proof, blockHash } = syntheticDepthProof(rawTx, height, MERKLE_DEPTH);
    await (blockHashOracle as any).setBlockHash(height, blockHash);
    height += 1;
    return proof;
  };

  // --- deposit ---
  const depositSats = 100_000n;
  const rawDeposit = depositTx(owner.address, encHash, depositSats, 25_000n);
  recorder.targetOp({
    phase: "deposit",
    name: "deposit.sourceTx",
    label: "Bitcoin deposit tx (OP_RETURN + change)",
    usage: { kind: "bitcoin-vsize", ...bitcoinTxSizes(rawDeposit) },
  });
  const depositProof = await proofFor(rawDeposit);
  await recordCall({
    recorder,
    phase: "deposit",
    name: "deposit.mint",
    label: "Prove + mint on backend",
    contract: asset,
    method: "deposit",
    args: [rawDeposit, depositProof],
  });

  // --- withdrawal ---
  await recordCall({
    recorder,
    phase: "withdrawal",
    name: "lockWithdrawal",
    label: "Lock spending balance (burn)",
    contract: asset,
    method: "lockWithdrawal",
    args: [80_000n, encAccount],
    value: 1000n,
  });

  const depositTxId = reverseHex(dsha(stripWitness(rawDeposit)));
  const rawWithdrawal = witnessTx(
    depositTxId,
    1,
    owner.address,
    encPubkey,
    "0x" + "33".repeat(20),
    60_000n,
    39_500n,
    DUMMY_SIG,
  );
  recorder.targetOp({
    phase: "withdrawal",
    name: "withdrawal.sourceTx",
    label: "Bitcoin withdrawal tx (committee-signed)",
    usage: { kind: "bitcoin-vsize", ...bitcoinTxSizes(rawWithdrawal) },
  });
  const withdrawProof = await proofFor(rawWithdrawal);
  await recordCall({
    recorder,
    phase: "withdrawal",
    name: "finalizeWithdrawal",
    label: "Prove withdrawal on backend",
    contract: asset.connect(prover),
    method: "finalizeWithdrawal",
    args: [rawWithdrawal, withdrawProof, encAccount],
  });

  // --- native baseline ---
  recorder.targetOp({
    phase: "native",
    name: "native.transfer",
    label: "Plain P2WPKH transfer (no bridge binding)",
    usage: { kind: "bitcoin-vsize", ...bitcoinTxSizes(nativeTransferTx(60_000n, 39_500n)) },
  });

  const path = recorder.write();
  console.log(`wrote ${path} (${recorder.result().operations.length} operations)`);
}

await main();
