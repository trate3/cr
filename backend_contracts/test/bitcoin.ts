import { anyValue } from "@nomicfoundation/hardhat-ethers-chai-matchers/withArgs";
import { expect } from "chai";
import { ethers as ethersPkg } from "ethers";
import { network } from "hardhat";

import {
  accountId,
  bip143P2wpkhPreimage,
  bip143P2wpkhPreimageMulti,
  BitcoinRpc,
  concat,
  dsha,
  encodeBitcoinProof,
  fetchInclusionProof,
  findP2wpkhOutput,
  hash160,
  le32,
  makeTrivialProof,
  mineTxProof,
  opReturnAddress,
  output,
  p2wpkh,
  p2wpkhAddress,
  push,
  reverseHex,
  segwitTx,
  sendDepositTx,
  input as txInput,
  unsignedWitnessPolicyTx,
  varInt,
  withdrawalOutputs,
  witnessTx,
} from "../scripts/bitcoin/tx-helpers.js";
import {
  createSigningCommittee,
  derEncodeSignature,
  MockSigningCommittee,
} from "../scripts/signing-committee.js";
import {
  dockerAvailable,
  startBitcoinRegtest,
  type BitcoinRegtest,
} from "./support/chains/bitcoinRegtest.js";
import {
  provisionRealCommittee,
  shouldProvisionRealCommittee,
  type RealCommittee,
} from "./support/realCommittee.js";

const { ethers } = await network.connect();

function fakeInput(sequence = 0xffffffff): string {
  return concat(["0x" + "11".repeat(32), le32(0), push("0x"), le32(sequence)]);
}

function syntheticDepositTx(sender: string, encHash: string, amount: bigint): string {
  return concat([
    le32(2),
    varInt(1),
    fakeInput(),
    varInt(2),
    output(0n, opReturnAddress(sender)),
    output(amount, p2wpkh(encHash)),
    le32(0),
  ]);
}

function syntheticWithdrawalTx(
  spender: string,
  encPubkey: string,
  recipientHash: string,
  amount: bigint,
  change: bigint,
  prevTxid: string,
  prevVout: number,
): string {
  const encHash = hash160(encPubkey);
  return concat([
    le32(2),
    "0x0001",
    varInt(1),
    txInput(prevTxid, prevVout),
    varInt(3),
    output(0n, opReturnAddress(spender)),
    output(change, p2wpkh(encHash)),
    output(amount, p2wpkh(recipientHash)),
    varInt(2),
    push(
      "0x3044022001010101010101010101010101010101010101010101010101010101010101010220010101010101010101010101010101010101010101010101010101010101010101",
    ),
    push(encPubkey),
    le32(0),
  ]);
}

async function setupBitcoinRegtestWallet(rpcUrl: string): Promise<BitcoinRpc> {
  const root = new BitcoinRpc(rpcUrl);
  try {
    await root.call("createwallet", ["crossroads"]);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes("Database already exists")) {
      throw err;
    }
  }
  const wallet = root.wallet("crossroads");
  const address = await wallet.call<string>("getnewaddress", ["", "bech32"]);
  const blocks = await wallet.call<number>("getblockcount");
  if (blocks < 101) {
    await wallet.call("generatetoaddress", [101 - blocks, address]);
  }
  return wallet;
}

describe("Crossroads Bitcoin tests", function () {
  let realCommittee: RealCommittee | null = null;
  let regtest: BitcoinRegtest | null = null;

  before(async function () {
    if (!shouldProvisionRealCommittee()) return;
    this.timeout(300_000);
    if (!dockerAvailable()) this.skip();
    regtest = await startBitcoinRegtest();
    process.env.BITCOIN_RPC_URL = regtest.rpcUrl;
    realCommittee = await provisionRealCommittee();
  });

  after(async function () {
    await realCommittee?.stop();
    await regtest?.stop();
  });

  async function deployStack() {
    const [owner, prover] = await ethers.getSigners();
    const BlockHashOracle = await ethers.getContractFactory("TrivialBitcoinBlockHashOracle");
    const blockHashOracle = await BlockHashOracle.deploy();
    await blockHashOracle.waitForDeployment();

    const BridgeOracle = await ethers.getContractFactory("BitcoinBridgeOracle");
    const bridgeOracle = await BridgeOracle.deploy(blockHashOracle);
    await bridgeOracle.waitForDeployment();

    const Asset = await ethers.getContractFactory("CrossroadsAssetContract");
    const asset = await Asset.deploy("Crossroads Wrapped BTC", "cWBTC", bridgeOracle, 1, 1000);
    await asset.waitForDeployment();

    let nextBlockHeight = 100;
    const prepareProof = async (rawTx: string): Promise<{ proof: string; txid: string }> => {
      const height = nextBlockHeight++;
      const { proof, blockHash, txid } = makeTrivialProof(rawTx, height);
      await (blockHashOracle as any).setBlockHash(height, blockHash);
      return { proof, txid };
    };

    return { owner, prover, blockHashOracle, bridgeOracle, asset, prepareProof };
  }

  it("processes P2WPKH Bitcoin deposits with an inclusion proof", async () => {
    const { owner, asset, prepareProof } = await deployStack();
    const encHash = "0x" + "22".repeat(20);
    const encAccount = accountId(encHash);
    const rawTx = syntheticDepositTx(owner.address, encHash, 50_000n);
    const { proof, txid } = await prepareProof(rawTx);

    await asset.registerEncumberedAccount(encAccount);
    // Initial deposit burns 546 sats (UTXO dust marker); user gets deposit - 546.
    await expect(asset.deposit(rawTx, proof))
      .to.emit(asset, "DepositProcessed")
      .withArgs(owner.address, encAccount, 49_454n, txid);
    expect(await asset.balanceOf(owner.address)).to.equal(49_454n);
  });

  it("authorizes and finalizes P2WPKH Bitcoin withdrawals", async () => {
    const { owner, prover, asset, prepareProof } = await deployStack();
    const encWallet = ethersPkg.Wallet.createRandom();
    const encPubkey = ethers.SigningKey.computePublicKey(encWallet.privateKey, true);
    const encHash = hash160(encPubkey);
    const encAccount = accountId(encHash);
    const recipientHash = "0x" + "33".repeat(20);
    const rawDeposit = syntheticDepositTx(owner.address, encHash, 100_000n);
    const depositTxId = reverseHex(dsha(rawDeposit));
    const rawWithdrawal = syntheticWithdrawalTx(
      owner.address,
      encPubkey,
      recipientHash,
      60_000n,
      39_500n,
      depositTxId,
      1,
    );

    const { proof: depositProof } = await prepareProof(rawDeposit);
    const { proof: withdrawProof } = await prepareProof(rawWithdrawal);

    await asset.registerEncumberedAccount(encAccount);
    await asset.deposit(rawDeposit, depositProof);
    await asset.lockWithdrawal(80_000n, encAccount, { value: 1000 });

    expect(await asset.canSign(owner.address, encAccount, rawWithdrawal)).to.equal(true);

    // amountSpent = input - change = 100k - 39_500 = 60_500 (incl 500-sat fee from pool).
    await expect(asset.connect(prover).finalizeWithdrawal(rawWithdrawal, withdrawProof, encAccount))
      .to.emit(asset, "WithdrawalFinalized")
      .withArgs(owner.address, encAccount, 60_500n, 1000n, anyValue);
    // Deposit advances epoch 0->1, withdrawal 1->2.
    expect(await asset.accountEpoch(encAccount)).to.equal(2n);
  });

  it("uses btc-sha256 DER signatures from the signing committee helper", async () => {
    const previousKind = process.env.ECDSA_SIGNATURE_KIND;
    process.env.ECDSA_SIGNATURE_KIND = "btc-sha256";
    try {
      const { owner, asset, prepareProof } = await deployStack();
      const committee = new MockSigningCommittee(asset as any);
      const encPubkey = committee.getPublicKey()!;
      const encHash = hash160(encPubkey);
      const encAccount = accountId(encHash);
      const recipientHash = "0x" + "44".repeat(20);
      const rawDeposit = syntheticDepositTx(owner.address, encHash, 100_000n);
      const depositTxId = reverseHex(dsha(rawDeposit));
      const rawWithdrawal = syntheticWithdrawalTx(
        owner.address,
        encPubkey,
        recipientHash,
        25_000n,
        74_500n,
        depositTxId,
        1,
      );
      const { proof: depositProof } = await prepareProof(rawDeposit);

      expect(committee.getEncAddressId()).to.equal(encAccount);
      await committee.registerEncumberedAccount();
      await asset.deposit(rawDeposit, depositProof);
      await asset.lockWithdrawal(30_000n, encAccount, { value: 1000 });

      const signed = await committee.signRawMessage(rawWithdrawal, owner);
      const der = ethers.getBytes(signed.signature);
      expect(signed.signatureKind).to.equal("btc-sha256");
      expect(signed.signature).to.match(/^0x30/);
      expect(der[1]).to.equal(der.length - 2);
      expect(signed.publicKey).to.equal(encPubkey);
    } finally {
      if (previousKind === undefined) {
        delete process.env.ECDSA_SIGNATURE_KIND;
      } else {
        process.env.ECDSA_SIGNATURE_KIND = previousKind;
      }
    }
  });

  it("rejects a subsequent deposit that does not consume the current Crossroads UTXO", async () => {
    const { owner, asset, prepareProof } = await deployStack();
    const encHash = "0x" + "66".repeat(20);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);

    const firstDeposit = syntheticDepositTx(owner.address, encHash, 50_000n);
    const { proof: firstProof } = await prepareProof(firstDeposit);
    await asset.deposit(firstDeposit, firstProof);

    // A standalone tx (fakeInput) doesn't consume the prior UTXO, so it's treated
    // as "initial" - but the slot is already taken.
    const orphanDeposit = syntheticDepositTx(owner.address, encHash, 80_000n);
    const { proof: orphanProof } = await prepareProof(orphanDeposit);
    await expect(asset.deposit(orphanDeposit, orphanProof)).to.be.revertedWith(
      "Initial deposit requires no existing Crossroads UTXO",
    );
  });

  it("rejects a subsequent deposit that does not strictly increase the UTXO value", async () => {
    const { owner, asset, prepareProof } = await deployStack();
    const encHash = "0x" + "77".repeat(20);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);

    const firstDeposit = syntheticDepositTx(owner.address, encHash, 50_000n);
    const { proof: firstProof } = await prepareProof(firstDeposit);
    await asset.deposit(firstDeposit, firstProof);
    const firstTxId = reverseHex(dsha(firstDeposit));

    // Consumes the prior UTXO but uses equal value (no net deposit).
    const sameValue = concat([
      le32(2),
      varInt(1),
      txInput(firstTxId, 1),
      varInt(2),
      output(0n, opReturnAddress(owner.address)),
      output(50_000n, p2wpkh(encHash)),
      le32(0),
    ]);
    const { proof: sameValueProof } = await prepareProof(sameValue);
    await expect(asset.deposit(sameValue, sameValueProof)).to.be.revertedWith(
      "Subsequent deposit must increase Crossroads UTXO value",
    );
  });

  it("chains a subsequent deposit and mints only the value delta", async () => {
    const { owner, asset, prepareProof } = await deployStack();
    const encHash = "0x" + "88".repeat(20);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);

    const firstDeposit = syntheticDepositTx(owner.address, encHash, 50_000n);
    const { proof: firstProof } = await prepareProof(firstDeposit);
    await asset.deposit(firstDeposit, firstProof);
    const firstTxId = reverseHex(dsha(firstDeposit));
    // Initial deposit burns 546 sats (UTXO marker, above P2WPKH dust).
    expect(await asset.balanceOf(owner.address)).to.equal(49_454n);

    const chained = concat([
      le32(2),
      varInt(1),
      txInput(firstTxId, 1),
      varInt(2),
      output(0n, opReturnAddress(owner.address)),
      output(80_000n, p2wpkh(encHash)),
      le32(0),
    ]);
    const { proof: chainedProof, txid: chainedTxId } = await prepareProof(chained);
    // Subsequent deposits mint the full delta (no further burn).
    await expect(asset.deposit(chained, chainedProof))
      .to.emit(asset, "DepositProcessed")
      .withArgs(owner.address, encAccount, 30_000n, chainedTxId);
    expect(await asset.balanceOf(owner.address)).to.equal(79_454n);
  });

  it("canSign rejects a fragmented withdrawal but finalizeWithdrawal still follows Bitcoin if one mines", async () => {
    const { owner, prover, asset, bridgeOracle, prepareProof } = await deployStack();
    const encWallet = ethersPkg.Wallet.createRandom();
    const encPubkey = ethers.SigningKey.computePublicKey(encWallet.privateKey, true);
    const encHash = hash160(encPubkey);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);

    const rawDeposit = syntheticDepositTx(owner.address, encHash, 100_000n);
    const { proof: depositProof } = await prepareProof(rawDeposit);
    await asset.deposit(rawDeposit, depositProof);
    await asset.lockWithdrawal(80_000n, encAccount, { value: 1000 });
    const depositTxId = reverseHex(dsha(rawDeposit));

    const fragmented = concat([
      le32(2),
      "0x0001",
      varInt(1),
      txInput(depositTxId, 1),
      varInt(3),
      output(0n, opReturnAddress(owner.address)),
      output(20_000n, p2wpkh(encHash)),
      output(19_500n, p2wpkh(encHash)),
      varInt(2),
      push(
        "0x3044022001010101010101010101010101010101010101010101010101010101010101010220010101010101010101010101010101010101010101010101010101010101010101",
      ),
      push(encPubkey),
      le32(0),
    ]);
    // canSign must refuse so the committee never signs a fragmenting withdrawal.
    expect(await asset.canSign(owner.address, encAccount, fragmented)).to.equal(false);

    // If mined anyway, finalize must accept it (else the bridge freezes).
    // amountSpent = cur.value - sum(fragments) = 100k - 39_500 = 60_500.
    const { proof: fragmentedProof } = await prepareProof(fragmented);
    await expect(asset.connect(prover).finalizeWithdrawal(fragmented, fragmentedProof, encAccount))
      .to.emit(asset, "WithdrawalFinalized")
      .withArgs(owner.address, encAccount, 60_500n, 1000n, anyValue);
    // Bridge clears its UTXO; fragments are unreachable but encAccount can restart.
    const epoch = await (bridgeOracle as any).currentEpoch(encAccount);
    const cur = await (bridgeOracle as any).crossroadsUtxoByEpoch(encAccount, epoch);
    expect(cur.value).to.equal(0n);
  });

  it("canSign rejects a multi-input withdrawal but finalizeWithdrawal still follows Bitcoin if one mines", async () => {
    const { owner, prover, asset, bridgeOracle, prepareProof } = await deployStack();
    const encWallet = ethersPkg.Wallet.createRandom();
    const encPubkey = ethers.SigningKey.computePublicKey(encWallet.privateKey, true);
    const encHash = hash160(encPubkey);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);

    const rawDeposit = syntheticDepositTx(owner.address, encHash, 100_000n);
    const { proof: depositProof } = await prepareProof(rawDeposit);
    await asset.deposit(rawDeposit, depositProof);
    await asset.lockWithdrawal(80_000n, encAccount, { value: 1000 });
    const depositTxId = reverseHex(dsha(rawDeposit));

    // Tx consuming the Crossroads UTXO plus an external UTXO, routing padded
    // change back to the encumbered address.
    const recipientHash = "0x" + "99".repeat(20);
    const fakePrevTxid = "0x" + "ab".repeat(32);
    const multiInput = concat([
      le32(2),
      "0x0001",
      varInt(2),
      txInput(depositTxId, 1),
      txInput(fakePrevTxid, 0),
      varInt(3),
      output(0n, opReturnAddress(owner.address)),
      output(99_500n, p2wpkh(encHash)),
      output(50_000n, p2wpkh(recipientHash)),
      varInt(2),
      push(
        "0x3044022001010101010101010101010101010101010101010101010101010101010101010220010101010101010101010101010101010101010101010101010101010101010101",
      ),
      push(encPubkey),
      varInt(0),
      le32(0),
    ]);
    // canSign refuses (committee never signs multi-input withdrawals).
    expect(await asset.canSign(owner.address, encAccount, multiInput)).to.equal(false);

    // Finalize: change (99_500) capped at consumed UTXO (100_000), so
    // amountSpent = 100_000 - 99_500 = 500. New UTXO is the change output.
    const { proof: multiProof } = await prepareProof(multiInput);
    await expect(asset.connect(prover).finalizeWithdrawal(multiInput, multiProof, encAccount))
      .to.emit(asset, "WithdrawalFinalized")
      .withArgs(owner.address, encAccount, 500n, 1000n, anyValue);
    const epoch = await (bridgeOracle as any).currentEpoch(encAccount);
    const cur = await (bridgeOracle as any).crossroadsUtxoByEpoch(encAccount, epoch);
    expect(cur.value).to.equal(99_500n);
  });

  it("canSign refuses non-RBF withdrawals but finalizeWithdrawal still follows Bitcoin if one mines", async () => {
    const { owner, prover, asset, prepareProof } = await deployStack();
    const encWallet = ethersPkg.Wallet.createRandom();
    const encPubkey = ethers.SigningKey.computePublicKey(encWallet.privateKey, true);
    const encHash = hash160(encPubkey);
    const encAccount = accountId(encHash);
    const recipientHash = "0x" + "dd".repeat(20);

    const rawDeposit = syntheticDepositTx(owner.address, encHash, 100_000n);
    const { proof: depositProof } = await prepareProof(rawDeposit);
    const depositTxId = reverseHex(dsha(rawDeposit));

    await asset.registerEncumberedAccount(encAccount);
    await asset.deposit(rawDeposit, depositProof);
    await asset.lockWithdrawal(80_000n, encAccount, { value: 1000 });

    // Hand-rolled withdrawal that uses sequence 0xffffffff (final, non-RBF).
    const nonRbfSequence = 0xffffffff;
    const nonRbfWithdrawal = concat([
      le32(2),
      "0x0001",
      varInt(1),
      txInput(depositTxId, 1, nonRbfSequence),
      varInt(3),
      output(0n, opReturnAddress(owner.address)),
      output(39_500n, p2wpkh(encHash)),
      output(60_000n, p2wpkh(recipientHash)),
      varInt(2),
      push(
        "0x3044022001010101010101010101010101010101010101010101010101010101010101010220010101010101010101010101010101010101010101010101010101010101010101",
      ),
      push(encPubkey),
      le32(0),
    ]);

    // canSign refuses so the committee never signs non-RBF in the first place.
    expect(await asset.canSign(owner.address, encAccount, nonRbfWithdrawal)).to.equal(false);

    // But once such a tx is on Bitcoin, RBF no longer matters; finalize accepts it.
    const { proof: withdrawProof } = await prepareProof(nonRbfWithdrawal);
    await expect(
      asset.connect(prover).finalizeWithdrawal(nonRbfWithdrawal, withdrawProof, encAccount),
    )
      .to.emit(asset, "WithdrawalFinalized")
      .withArgs(owner.address, encAccount, 60_500n, 1000n, anyValue);
  });

  it("canSign rejects a full-drain withdrawal; finalize emits inconsistency rather than freezing", async () => {
    const { owner, prover, asset, bridgeOracle, prepareProof } = await deployStack();
    const encWallet = ethersPkg.Wallet.createRandom();
    const encPubkey = ethers.SigningKey.computePublicKey(encWallet.privateKey, true);
    const encHash = hash160(encPubkey);
    const encAccount = accountId(encHash);
    const recipientHash = "0x" + "ee".repeat(20);
    const rawDeposit = syntheticDepositTx(owner.address, encHash, 100_000n);
    const depositTxId = reverseHex(dsha(rawDeposit));
    // Full-drain attempt: max spending balance is 99_454 (100k - 546 burn) but
    // the tx asks for 100_000, so canSign should refuse.
    const rawWithdrawal = syntheticWithdrawalTx(
      owner.address,
      encPubkey,
      recipientHash,
      99_500n,
      0n, // change = 0 -> no encumbered output, attempted full drain
      depositTxId,
      1,
    );
    const { proof: depositProof } = await prepareProof(rawDeposit);
    const { proof: withdrawProof } = await prepareProof(rawWithdrawal);

    await asset.registerEncumberedAccount(encAccount);
    await asset.deposit(rawDeposit, depositProof);
    // Lock all owned cWBTC (100k deposit - 546 burn).
    await asset.lockWithdrawal(99_454n, encAccount, { value: 1000 });

    // canSign refuses: cost (100k) > spendingBalance (99_454).
    expect(await asset.canSign(owner.address, encAccount, rawWithdrawal)).to.equal(false);

    // If mined anyway, finalize emits WithdrawalInconsistency and charges
    // min(balance, amountSpent) instead of reverting, so funds never freeze.
    await expect(asset.connect(prover).finalizeWithdrawal(rawWithdrawal, withdrawProof, encAccount))
      .to.emit(asset, "WithdrawalInconsistency")
      .withArgs(owner.address, encAccount, anyValue, 99_454n, 100_000n)
      .and.to.emit(asset, "WithdrawalFinalized")
      .withArgs(owner.address, encAccount, 100_000n, 1000n, anyValue);
    const epoch = await (bridgeOracle as any).currentEpoch(encAccount);
    const cur = await (bridgeOracle as any).crossroadsUtxoByEpoch(encAccount, epoch);
    expect(cur.value).to.equal(0n);
  });

  it("credits a second depositor (not the encAccount opener) for a consolidation deposit", async () => {
    const { owner, asset, bridgeOracle, prepareProof } = await deployStack();
    const encHash = "0x" + "be".repeat(20);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);
    const initial = syntheticDepositTx(owner.address, encHash, 100_000n);
    const initialTxId = reverseHex(dsha(initial));
    const { proof: initialProof } = await prepareProof(initial);
    await asset.deposit(initial, initialProof);
    // Initial deposit burns 546 sats; owner has newValue - 546.
    expect(await asset.balanceOf(owner.address)).to.equal(99_454n);

    // A different account consolidates its own funds into the same encAccount.
    // It has no spending balance and never paid the proof subsidy; fresh random
    // address since it doesn't sign anything EVM-side.
    const otherDepositor = ethersPkg.Wallet.createRandom();
    expect(otherDepositor.address).to.not.equal(owner.address);
    expect(await asset.balanceOf(otherDepositor.address)).to.equal(0n);
    expect(await asset.spendingBalance(otherDepositor.address, encAccount)).to.equal(0n);
    expect(await asset.withdrawalProofSubsidy(otherDepositor.address)).to.equal(0n);

    // Consolidation deposit: consume current UTXO + own (fake) input, produce a
    // strictly-larger encumbered output; OP_RETURN binds credit to their address.
    const otherDepositorFakePrev = "0x" + "be".repeat(32);
    const consolidation = concat([
      le32(2),
      varInt(2),
      txInput(otherDepositorFakePrev, 0),
      txInput(initialTxId, 1),
      varInt(2),
      output(0n, opReturnAddress(otherDepositor.address)),
      output(170_000n, p2wpkh(encHash)),
      le32(0),
    ]);
    expect(await asset.canSign(otherDepositor.address, encAccount, consolidation)).to.equal(true);

    // deposit credits the OP_RETURN address the net delta (170k - 100k = 70k);
    // opener's balance untouched, new UTXO at the next epoch.
    const { proof: consolidationProof, txid: consolidationTxId } =
      await prepareProof(consolidation);
    await expect(asset.deposit(consolidation, consolidationProof))
      .to.emit(asset, "DepositProcessed")
      .withArgs(otherDepositor.address, encAccount, 70_000n, consolidationTxId);
    expect(await asset.balanceOf(owner.address)).to.equal(99_454n);
    expect(await asset.balanceOf(otherDepositor.address)).to.equal(70_000n);
    expect(await asset.accountEpoch(encAccount)).to.equal(2n);
    const cur = await (bridgeOracle as any).crossroadsUtxoByEpoch(
      encAccount,
      await (bridgeOracle as any).currentEpoch(encAccount),
    );
    expect(cur.value).to.equal(170_000n);
  });

  it("permits anyone to request a signature for a consolidation deposit regardless of spending balance", async () => {
    const { owner, asset, prepareProof } = await deployStack();
    const encHash = "0x" + "ab".repeat(20);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);

    const initial = syntheticDepositTx(owner.address, encHash, 100_000n);
    const initialTxId = reverseHex(dsha(initial));
    const { proof: initialProof } = await prepareProof(initial);
    await asset.deposit(initial, initialProof);

    // Second depositor (no balance, no subsidy) builds a consolidation deposit:
    // current UTXO + own input -> strictly-larger output, OP_RETURN binds their
    // address for the net-delta credit.
    const externalDepositor = ethersPkg.Wallet.createRandom();
    const fakeOwnPrevTxid = "0x" + "cd".repeat(32);
    const consolidation = concat([
      le32(2),
      varInt(2),
      txInput(fakeOwnPrevTxid, 0),
      txInput(initialTxId, 1),
      varInt(2),
      output(0n, opReturnAddress(externalDepositor.address)),
      output(200_000n, p2wpkh(encHash)),
      le32(0),
    ]);

    // canSign true: newValue > cur.value -> cost 0, so no balance/subsidy gate;
    // isValidForEpoch's deposit branch accepts the multi-input shape.
    expect(await asset.canSign(externalDepositor.address, encAccount, consolidation)).to.equal(
      true,
    );
    // Sanity: a withdrawal-shaped request from the same zero-balance depositor
    // is rejected (it would drain the pool).
    const recipientHash = "0x" + "ef".repeat(20);
    const drainAttempt = concat([
      le32(2),
      varInt(1),
      txInput(initialTxId, 1),
      varInt(3),
      output(0n, opReturnAddress(externalDepositor.address)),
      output(50_000n, p2wpkh(encHash)),
      output(49_000n, p2wpkh(recipientHash)),
      le32(0),
    ]);
    expect(await asset.canSign(externalDepositor.address, encAccount, drainAttempt)).to.equal(
      false,
    );
  });

  it("rejects re-submitting the same transaction as both a deposit and a withdrawal", async () => {
    const { owner, prover, asset, prepareProof } = await deployStack();
    const encHash = "0x" + "aa".repeat(20);
    const encAccount = accountId(encHash);
    await asset.registerEncumberedAccount(encAccount);

    const rawDeposit = syntheticDepositTx(owner.address, encHash, 50_000n);
    const { proof: depositProof } = await prepareProof(rawDeposit);
    await asset.deposit(rawDeposit, depositProof);

    // Same bytes to finalizeWithdrawal: the oracle's shared processedTransaction
    // map rejects it regardless of the asset's per-role maps.
    await expect(
      asset.connect(prover).finalizeWithdrawal(rawDeposit, depositProof, encAccount),
    ).to.be.revertedWith("Transaction already processed");
  });

  it("handles a chained deposit even if the wallet change output precedes the encumbered output", async () => {
    const { owner, asset, prepareProof } = await deployStack();
    const encHash = "0x" + "bb".repeat(20);
    const encAccount = accountId(encHash);
    const walletChangeHash = "0x" + "cc".repeat(20);
    await asset.registerEncumberedAccount(encAccount);

    const firstDeposit = syntheticDepositTx(owner.address, encHash, 50_000n);
    const { proof: firstProof } = await prepareProof(firstDeposit);
    await asset.deposit(firstDeposit, firstProof);
    const firstTxId = reverseHex(dsha(firstDeposit));

    // Wallet change is placed BEFORE the encumbered output; pre-fix this
    // misidentified the destination as the wallet change hash.
    const chained = concat([
      le32(2),
      varInt(1),
      txInput(firstTxId, 1),
      varInt(3),
      output(0n, opReturnAddress(owner.address)),
      output(10_000n, p2wpkh(walletChangeHash)),
      output(80_000n, p2wpkh(encHash)),
      le32(0),
    ]);
    const { proof: chainedProof, txid: chainedTxId } = await prepareProof(chained);
    await expect(asset.deposit(chained, chainedProof))
      .to.emit(asset, "DepositProcessed")
      .withArgs(owner.address, encAccount, 30_000n, chainedTxId);
    // 546-sat initial burn; subsequent deposits mint the full delta on top.
    expect(await asset.balanceOf(owner.address)).to.equal(79_454n);
  });

  it("verifies real inclusion proofs from a multi-transaction block and rejects replays", async function () {
    if (process.env.BITCOIN_RPC_URL === undefined) this.skip();
    this.timeout(120_000);
    const wallet = await setupBitcoinRegtestWallet(process.env.BITCOIN_RPC_URL!);
    const { owner, prover, blockHashOracle, asset } = await deployStack();

    // Several deposits mined into one block: multi-level merkle paths at varied
    // indices, where single-tx blocks only ever exercise a one-element path.
    const deposits: { txid: string; rawTx: string; encAccount: string }[] = [];
    for (let i = 0; i < 4; i++) {
      const encHash = ethersPkg.hexlify(ethersPkg.randomBytes(20));
      const encAccount = accountId(encHash);
      await asset.registerEncumberedAccount(encAccount);
      const sent = await sendDepositTx(wallet, owner.address, encHash, "0.00050000", "regtest");
      deposits.push({ ...sent, encAccount });
    }
    const miningAddress = await wallet.call<string>("getnewaddress", ["", "bech32"]);
    await wallet.call("generatetoaddress", [1, miningAddress]);

    let blockHashSet = false;
    for (const deposit of deposits) {
      const proof = await fetchInclusionProof(wallet, deposit.txid);
      if (!blockHashSet) {
        await blockHashOracle.setBlockHash(proof.height, dsha(proof.header));
        blockHashSet = true;
      }
      expect(proof.proof.length).to.be.greaterThan(1);
      await expect(
        asset.deposit(
          deposit.rawTx,
          encodeBitcoinProof(proof.height, proof.header, proof.proof, proof.txIndex),
        ),
      )
        .to.emit(asset, "DepositProcessed")
        .withArgs(owner.address, deposit.encAccount, 49_454n, anyValue);
    }

    // Same real tx is rejected in both roles (the oracle's shared replay guard
    // fires before the asset's per-role map).
    const first = deposits[0];
    const firstProof = await fetchInclusionProof(wallet, first.txid);
    const encoded = encodeBitcoinProof(
      firstProof.height,
      firstProof.header,
      firstProof.proof,
      firstProof.txIndex,
    );
    await expect(asset.deposit(first.rawTx, encoded)).to.be.revertedWith(
      "Transaction already processed",
    );
    await expect(
      asset.connect(prover).finalizeWithdrawal(first.rawTx, encoded, first.encAccount),
    ).to.be.revertedWith("Transaction already processed");
  });

  it("processes real Bitcoin regtest deposits and withdrawals", async function () {
    // Requires a Bitcoin regtest node (before() hook for
    // test:real-committee:bitcoin); skipped otherwise.
    if (process.env.BITCOIN_RPC_URL === undefined) this.skip();
    this.timeout(180_000);
    const previousKind = process.env.ECDSA_SIGNATURE_KIND;
    process.env.ECDSA_SIGNATURE_KIND = "btc-sha256";
    const committeeWasReal = process.env.SIGNING_COMMITTEE === "real";
    const committeeNeedsSetup = committeeWasReal;
    let committee: ReturnType<typeof createSigningCommittee> | undefined;
    try {
      const wallet = await setupBitcoinRegtestWallet(process.env.BITCOIN_RPC_URL!);
      const { owner, prover, blockHashOracle, asset } = await deployStack();
      committee = createSigningCommittee(asset as any, owner);
      if (committeeNeedsSetup) {
        await committee.setup();
      }
      const encPubkey = committee.getPublicKey()!;
      const encHash = hash160(encPubkey);
      const encAccount = accountId(encHash);
      expect(committee.getEncAddressId()).to.equal(encAccount);
      await committee.registerEncumberedAccount();

      const deposit = await sendDepositTx(wallet, owner.address, encHash, "0.00100000", "regtest");
      const depositProof = await mineTxProof(wallet, deposit.txid);
      await blockHashOracle.setBlockHash(depositProof.height, dsha(depositProof.header));
      await expect(
        asset.deposit(
          deposit.rawTx,
          encodeBitcoinProof(
            depositProof.height,
            depositProof.header,
            depositProof.proof,
            depositProof.txIndex,
          ),
        ),
      )
        .to.emit(asset, "DepositProcessed")
        .withArgs(owner.address, encAccount, 99_454n, anyValue);

      await asset.lockWithdrawal(80_000n, encAccount, { value: 1000 });
      const utxo = await findP2wpkhOutput(wallet, deposit.rawTx, encHash);
      const recipientHash = "0x" + "55".repeat(20);
      const spendAmount = 25_000n;
      const fee = 500n;
      const change = utxo.value - spendAmount - fee;
      const outputs = withdrawalOutputs(owner.address, encHash, recipientHash, spendAmount, change);
      const preimage = bip143P2wpkhPreimage(deposit.txid, utxo.vout, utxo.value, encHash, outputs);
      const policyTx = unsignedWitnessPolicyTx(
        deposit.txid,
        utxo.vout,
        owner.address,
        encPubkey,
        recipientHash,
        spendAmount,
        change,
      );
      expect(await (asset as any).canSign(owner.address, encAccount, policyTx)).to.equal(true);

      const sighashMidstate = ethers.sha256(preimage);
      const signed = await committee.signRawMessage(sighashMidstate, owner, policyTx);
      expect(signed.signatureKind).to.equal("btc-sha256");
      const signedTx = witnessTx(
        deposit.txid,
        utxo.vout,
        owner.address,
        encPubkey,
        recipientHash,
        spendAmount,
        change,
        ethers.concat([signed.signature, "0x01"]),
      );
      const withdrawTxid = await wallet.call<string>("sendrawtransaction", [signedTx.slice(2)]);
      const withdrawProof = await mineTxProof(wallet, withdrawTxid);
      await blockHashOracle.setBlockHash(withdrawProof.height, dsha(withdrawProof.header));

      const withdrawProofEncoded = encodeBitcoinProof(
        withdrawProof.height,
        withdrawProof.header,
        withdrawProof.proof,
        withdrawProof.txIndex,
      );
      await expect(
        asset.connect(prover).finalizeWithdrawal(signedTx, withdrawProofEncoded, encAccount),
      )
        .to.emit(asset, "WithdrawalFinalized")
        .withArgs(owner.address, encAccount, spendAmount + fee, 1000n, anyValue);
      // Initial deposit advances the epoch 0->1; withdrawal advances 1->2.
      expect(await asset.accountEpoch(encAccount)).to.equal(2n);

      await expect(
        asset.connect(prover).finalizeWithdrawal(signedTx, withdrawProofEncoded, encAccount),
      ).to.be.revertedWith("Withdrawal already processed");

      // The finalize paid the whole 1000-sat subsidy; top it back up so later
      // canSign refusals are attributable to the tx shape, not a drained subsidy.
      expect(await asset.withdrawalProofSubsidy(owner.address)).to.equal(0n);
      await asset.fundWithdrawalProofSubsidy({ value: 1000 });

      // A fragmenting withdrawal (two encumbered outputs) on the current change
      // UTXO: canSign refuses, and the committee itself must refuse to sign.
      const fragmented = segwitTx(
        [txInput(withdrawTxid, 1)],
        [
          output(0n, opReturnAddress(owner.address)),
          output(37_000n, p2wpkh(encHash)),
          output(37_000n, p2wpkh(encHash)),
        ],
        [["0x30440220" + "01".repeat(32) + "0220" + "01".repeat(32) + "01", encPubkey]],
      );
      expect(await (asset as any).canSign(owner.address, encAccount, fragmented)).to.equal(false);
      let denied = false;
      try {
        await committee.signRawMessage(ethers.sha256(fragmented), owner, fragmented);
      } catch {
        denied = true;
      }
      expect(denied, "committee signed a fragmenting withdrawal").to.equal(true);

      // Consolidation deposit: an external key adds 30k sats to the encumbered
      // UTXO in a 2-input tx, signing its own input while the committee signs the
      // encumbered one. Cost is 0, so the balance-less prover may request it.
      const extKey = new ethers.SigningKey(ethersPkg.Wallet.createRandom().privateKey);
      const extPubkey = ethers.SigningKey.computePublicKey(extKey.privateKey, true);
      const extHash = hash160(extPubkey);
      const fundTxid = await wallet.call<string>("sendtoaddress", [
        p2wpkhAddress(extHash, "regtest"),
        "0.00030000",
      ]);
      const fundRaw = `0x${await wallet.call<string>("getrawtransaction", [fundTxid])}`;
      const extUtxo = await findP2wpkhOutput(wallet, fundRaw, extHash);

      // change (74_500) + 29_500 contribution; the remaining 500 sats pay the fee.
      const consolidatedValue = change + 29_500n;
      const consolidationOutputs = [
        output(0n, opReturnAddress(prover.address)),
        output(consolidatedValue, p2wpkh(encHash)),
      ];
      const consolidationOutpoints = [
        { txid: fundTxid, vout: extUtxo.vout },
        { txid: withdrawTxid, vout: 1 },
      ];
      const consolidationInputs = [txInput(fundTxid, extUtxo.vout), txInput(withdrawTxid, 1)];
      const consolidationPolicy = segwitTx(consolidationInputs, consolidationOutputs, [
        ["0x30440220" + "01".repeat(32) + "0220" + "01".repeat(32) + "01", extPubkey],
        ["0x30440220" + "01".repeat(32) + "0220" + "01".repeat(32) + "01", encPubkey],
      ]);
      expect(
        await (asset as any).canSign(prover.address, encAccount, consolidationPolicy),
      ).to.equal(true);

      const consolidationOuts = concat(consolidationOutputs);
      const encPreimage = bip143P2wpkhPreimageMulti(
        consolidationOutpoints,
        1,
        change,
        encHash,
        consolidationOuts,
      );
      const encSigned = await committee.signRawMessage(
        ethers.sha256(encPreimage),
        prover,
        consolidationPolicy,
      );
      const extPreimage = bip143P2wpkhPreimageMulti(
        consolidationOutpoints,
        0,
        extUtxo.value,
        extHash,
        consolidationOuts,
      );
      const extSignature = derEncodeSignature(extKey.sign(dsha(extPreimage)));
      const consolidationTx = segwitTx(consolidationInputs, consolidationOutputs, [
        [ethers.concat([extSignature, "0x01"]), extPubkey],
        [ethers.concat([encSigned.signature, "0x01"]), encPubkey],
      ]);
      const consolidationTxid = await wallet.call<string>("sendrawtransaction", [
        consolidationTx.slice(2),
      ]);
      const consolidationProof = await mineTxProof(wallet, consolidationTxid);
      await blockHashOracle.setBlockHash(
        consolidationProof.height,
        dsha(consolidationProof.header),
      );
      // Credits the OP_RETURN address with the value delta (104_000 - 74_500).
      await expect(
        asset.deposit(
          consolidationTx,
          encodeBitcoinProof(
            consolidationProof.height,
            consolidationProof.header,
            consolidationProof.proof,
            consolidationProof.txIndex,
          ),
        ),
      )
        .to.emit(asset, "DepositProcessed")
        .withArgs(prover.address, encAccount, 29_500n, anyValue);
      expect(await asset.balanceOf(prover.address)).to.equal(29_500n);
      expect(await asset.accountEpoch(encAccount)).to.equal(3n);

      // Second withdrawal, now from the consolidated UTXO at the new epoch.
      const spend2 = 20_000n;
      const fee2 = 500n;
      const change2 = consolidatedValue - spend2 - fee2;
      const outputs2 = withdrawalOutputs(owner.address, encHash, recipientHash, spend2, change2);
      const preimage2 = bip143P2wpkhPreimage(
        consolidationTxid,
        1,
        consolidatedValue,
        encHash,
        outputs2,
      );
      const policy2 = unsignedWitnessPolicyTx(
        consolidationTxid,
        1,
        owner.address,
        encPubkey,
        recipientHash,
        spend2,
        change2,
      );
      expect(await (asset as any).canSign(owner.address, encAccount, policy2)).to.equal(true);
      const signed2 = await committee.signRawMessage(ethers.sha256(preimage2), owner, policy2);
      const signedTx2 = witnessTx(
        consolidationTxid,
        1,
        owner.address,
        encPubkey,
        recipientHash,
        spend2,
        change2,
        ethers.concat([signed2.signature, "0x01"]),
      );
      const withdraw2Txid = await wallet.call<string>("sendrawtransaction", [signedTx2.slice(2)]);
      const withdraw2Proof = await mineTxProof(wallet, withdraw2Txid);
      await blockHashOracle.setBlockHash(withdraw2Proof.height, dsha(withdraw2Proof.header));
      await expect(
        asset
          .connect(prover)
          .finalizeWithdrawal(
            signedTx2,
            encodeBitcoinProof(
              withdraw2Proof.height,
              withdraw2Proof.header,
              withdraw2Proof.proof,
              withdraw2Proof.txIndex,
            ),
            encAccount,
          ),
      )
        .to.emit(asset, "WithdrawalFinalized")
        .withArgs(owner.address, encAccount, spend2 + fee2, 1000n, anyValue);
      expect(await asset.accountEpoch(encAccount)).to.equal(4n);
      // Locked 80_000; spent 25_500 + 20_500 across the two withdrawals.
      expect(await asset.spendingBalance(owner.address, encAccount)).to.equal(34_000n);
    } finally {
      if (committee !== undefined && committeeNeedsSetup) {
        await committee.shutdown();
      }
      if (previousKind === undefined) {
        delete process.env.ECDSA_SIGNATURE_KIND;
      } else {
        process.env.ECDSA_SIGNATURE_KIND = previousKind;
      }
    }
  });
});
