// Measure EVM bridge resource usage on a local Hardhat EVM. The backend
// prove/finalize gas is dominated by Merkle-Patricia proof verification, whose
// depth tracks the source block's transaction count. We build the transactions
// trie ourselves at a configurable tx-count (keyed by rlp(index), exactly like a
// real block) so proof depth matches mainnet without needing debug_getRawBlock.
//
// Run: npx hardhat run cost-eval/measure-evm.ts

import { Trie } from "@ethereumjs/trie";
import { ethers as ethersPkg } from "ethers";
import { network } from "hardhat";

import { getRlpUint } from "../scripts/inclusion-proofs.js";
import { BACKEND_ENV } from "./env.js";
import { MeasurementRecorder, recordCall, recordDeploy } from "./harness.js";
import { calldataGas, calldataProfile } from "./resources.js";
import type { EvmGasUsage } from "./types.js";

const { ethers } = await network.connect();

// The deposit signer must equal signer[0] (the owner that locks the balance). On
// the local EVM that's the standard Hardhat account[0]; on a public testnet pass a
// fresh, funded key via COST_EVAL_OWNER_KEY (never commit it - known keys get swept).
const OWNER_KEY =
  process.env.COST_EVAL_OWNER_KEY ??
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const BLOCK_TXS = Number(process.env.COST_EVAL_EVM_BLOCK_TXS ?? 200);

// The withdrawal-proof reward is a relayer incentive denominated in the backend
// chain's native token - a per-chain deployment policy (0.1 may suit ROSE but is
// absurd for ETH), not a protocol cost, and absent from the cost tables. Gas is
// independent of these amounts, so we use small nominal defaults that exercise the
// reward-transfer path and fit a testnet faucet; override per chain as needed.
const REWARD_WEI = BigInt(process.env.COST_EVAL_EVM_REWARD_WEI ?? 1_000_000_000n.toString()); // 1 gwei
const SUBSIDY_WEI = BigInt(process.env.COST_EVAL_EVM_SUBSIDY_WEI ?? 2_000_000_000n.toString()); // 2 gwei

function intrinsicEvmTx(signedTx: string, data: string): EvmGasUsage {
  const profile = calldataProfile(data);
  return {
    kind: "evm-gas",
    gasUsed: BigInt(21_000 + calldataGas(profile)),
    signedTx,
    calldataZeroBytes: profile.zeroBytes,
    calldataNonZeroBytes: profile.nonZeroBytes,
  };
}

interface EvmProof {
  proof: string;
  blockHash: string;
  blockNumber: number;
}

/** Build an inclusion proof for `signedTx` at index 0 of a synthetic `blockTxs`-tx block. */
async function buildEvmProof(
  signedTx: string,
  blockNumber: number,
  blockTxs: number,
): Promise<EvmProof> {
  const trie = new Trie();
  await trie.put(ethers.getBytes(getRlpUint(0)), ethers.getBytes(signedTx));
  for (let i = 1; i < blockTxs; i++) {
    await trie.put(
      ethers.getBytes(getRlpUint(i)),
      ethers.getBytes("0x" + (0x10 + (i % 240)).toString(16).padStart(2, "0").repeat(80)),
    );
  }
  const txRoot = ethers.hexlify(trie.root());
  const zero32 = "0x" + "00".repeat(32);
  const header = [
    zero32, // parentHash
    zero32, // sha3Uncles
    "0x" + "00".repeat(20), // miner
    zero32, // stateRoot
    txRoot, // transactionsRoot (index 4)
    zero32, // receiptsRoot
    "0x" + "00".repeat(256), // logsBloom
    "0x", // difficulty
    ethers.toBeHex(blockNumber), // number (index 8)
    "0x", // gasLimit
    "0x", // gasUsed
    "0x", // timestamp
    "0x", // extraData
    zero32, // mixHash
    "0x" + "00".repeat(8), // nonce
  ];
  const rlpBlockHeader = ethers.encodeRlp(header);
  const stack = (await trie.createProof(ethers.getBytes(getRlpUint(0)))).map((node) =>
    ethers.decodeRlp(ethers.hexlify(node)),
  );
  const proof = ethers.AbiCoder.defaultAbiCoder().encode(
    ["tuple(bytes rlpBlockHeader, bytes transactionIndexRlp, bytes transactionProofStack)"],
    [
      {
        rlpBlockHeader,
        transactionIndexRlp: getRlpUint(0),
        transactionProofStack: ethers.encodeRlp(stack),
      },
    ],
  );
  return { proof, blockHash: ethers.keccak256(rlpBlockHeader), blockNumber };
}

function signedTransfer(
  wallet: ethersPkg.BaseWallet,
  to: string,
  value: bigint,
  nonce: number,
  data = "0x",
): Promise<string> {
  return wallet.signTransaction({
    type: 2,
    chainId: 1,
    nonce,
    maxPriorityFeePerGas: 10_000_000_000n,
    maxFeePerGas: 10_000_000_000n,
    gasLimit: 21_000n,
    to,
    value,
    data,
  });
}

async function main(): Promise<void> {
  const recorder = new MeasurementRecorder("ethereum", BACKEND_ENV, { blockTxs: BLOCK_TXS });
  const signers = await ethers.getSigners();
  const owner = signers[0];
  const prover = signers[1] ?? signers[0]; // a one-account testnet network reuses owner
  const ownerWallet = new ethersPkg.Wallet(OWNER_KEY);
  // Fixed key so the encumbered account (and thus every signed-tx byte, proof, and
  // gas figure) is deterministic and the measurement reproduces run to run.
  const encWallet = new ethersPkg.Wallet("0x" + "11".repeat(32));
  const encAccount = ethers.zeroPadValue(encWallet.address, 32);

  // --- setup ---
  const BlockHashOracle = await ethers.getContractFactory("TrivialBlockHashOracle");
  const blockHashOracle = await BlockHashOracle.deploy();
  await recordDeploy(
    recorder,
    "deploy.blockHashOracle",
    "Deploy block-hash oracle",
    blockHashOracle,
  );

  const Proveth = await ethers.getContractFactory("ProvethVerifier");
  const proveth = await Proveth.deploy();
  await recordDeploy(recorder, "deploy.provethVerifier", "Deploy MPT proof verifier", proveth);

  const TxSerializer = await ethers.getContractFactory("TransactionSerializer");
  const txSerializer = await TxSerializer.deploy();
  await recordDeploy(
    recorder,
    "deploy.txSerializer",
    "Deploy transaction serializer",
    txSerializer,
  );

  const BridgeOracle = await ethers.getContractFactory("BridgeOracle", {
    libraries: { TransactionSerializer: await txSerializer.getAddress() },
  });
  const bridgeOracle = await BridgeOracle.deploy(
    await blockHashOracle.getAddress(),
    await proveth.getAddress(),
  );
  await recordDeploy(recorder, "deploy.bridgeOracle", "Deploy EVM bridge oracle", bridgeOracle);

  const Asset = await ethers.getContractFactory("CrossroadsAssetContract");
  const asset = await Asset.deploy(
    "Crossroads Wrapped ETH",
    "cWETH",
    await bridgeOracle.getAddress(),
    1,
    REWARD_WEI,
    { gasLimit: 12_000_000 },
  );
  await recordDeploy(recorder, "deploy.asset", "Deploy asset contract", asset);

  await recordCall({
    recorder,
    phase: "setup",
    name: "registerEncumberedAccount",
    label: "Register encumbered account",
    contract: asset,
    method: "registerEncumberedAccount",
    args: [encAccount],
  });

  // --- deposit ---
  const depositValue = ethers.parseEther("0.2");
  const depositSigned = await signedTransfer(ownerWallet, encWallet.address, depositValue, 0);
  recorder.targetOp({
    phase: "deposit",
    name: "deposit.sourceTx",
    label: "Ethereum deposit tx (plain transfer)",
    usage: intrinsicEvmTx(depositSigned, "0x"),
  });

  const depositProof = await buildEvmProof(depositSigned, 1000, BLOCK_TXS);
  await (blockHashOracle as any).setBlockHash(depositProof.blockNumber, depositProof.blockHash);
  await recordCall({
    recorder,
    phase: "deposit",
    name: "deposit.mint",
    label: "Prove + mint on backend",
    contract: asset,
    method: "deposit",
    args: [depositSigned, depositProof.proof],
  });

  // --- standard ERC-20 transfer of the wrapped asset (steady-state, between
  // holders) --- the deposit minted cWETH to `owner`; move some to a fresh holder.
  // Chain-independent (plain ERC20), so it is measured once here.
  await recordCall({
    recorder,
    phase: "transfer",
    name: "erc20Transfer",
    label: "ERC-20 token transfer",
    contract: asset,
    method: "transfer",
    args: [prover.address, ethers.parseEther("0.05")],
  });

  // --- withdrawal ---
  await recordCall({
    recorder,
    phase: "withdrawal",
    name: "lockWithdrawal",
    label: "Lock spending balance (burn)",
    contract: asset,
    method: "lockWithdrawal",
    args: [ethers.parseEther("0.1"), encAccount],
    value: SUBSIDY_WEI,
  });

  const withdrawData = ethers.concat([owner.address]); // payload starts with the spender
  const withdrawSigned = await signedTransfer(
    encWallet,
    ethers.ZeroAddress,
    ethers.parseEther("0.07"),
    0,
    withdrawData,
  );
  recorder.targetOp({
    phase: "withdrawal",
    name: "withdrawal.sourceTx",
    label: "Ethereum withdrawal tx (committee-signed)",
    usage: intrinsicEvmTx(withdrawSigned, withdrawData),
  });

  const withdrawProof = await buildEvmProof(withdrawSigned, 1001, BLOCK_TXS);
  await (blockHashOracle as any).setBlockHash(withdrawProof.blockNumber, withdrawProof.blockHash);
  await recordCall({
    recorder,
    phase: "withdrawal",
    name: "finalizeWithdrawal",
    label: "Prove withdrawal on backend",
    contract: asset.connect(prover),
    method: "finalizeWithdrawal",
    args: [withdrawSigned, withdrawProof.proof, encAccount],
  });

  // --- native baseline ---
  const nativeSigned = await signedTransfer(
    ownerWallet,
    prover.address,
    ethers.parseEther("0.07"),
    1,
  );
  recorder.targetOp({
    phase: "native",
    name: "native.transfer",
    label: "Plain ETH transfer (no bridge binding)",
    usage: intrinsicEvmTx(nativeSigned, "0x"),
  });

  const path = recorder.write();
  console.log(`wrote ${path} (${recorder.result().operations.length} operations)`);
}

await main();
