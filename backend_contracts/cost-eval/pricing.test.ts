import { expect } from "chai";

import {
  backendFeeWei,
  bitcoinFeeSats,
  lamportsToUsd,
  satsToUsd,
  solanaFeeLamports,
  weiToUsd,
} from "./pricing.js";
import type { BitcoinVsizeUsage, EvmGasUsage, SolanaFeeUsage } from "./types.js";

const evmUsage = (gasUsed: bigint): EvmGasUsage => ({
  kind: "evm-gas",
  gasUsed,
  calldataZeroBytes: 0,
  calldataNonZeroBytes: 0,
});

describe("cost-eval pricing", () => {
  it("prices L1 execution with no data fee", () => {
    const fee = backendFeeWei(evmUsage(100_000n), {
      stack: "eth-l1",
      l2GasPriceWei: 20_000_000_000n, // 20 gwei
      extraFeeWei: 0n,
    });
    expect(fee.executionFeeWei).to.equal(2_000_000_000_000_000n);
    expect(fee.dataFeeWei).to.equal(0n);
    expect(fee.totalFeeWei).to.equal(2_000_000_000_000_000n);
  });

  it("adds the resolved L1 data fee for an OP Stack op", () => {
    const fee = backendFeeWei(evmUsage(100_000n), {
      stack: "op-stack",
      l2GasPriceWei: 1_000_000n, // 0.001 gwei L2
      extraFeeWei: 5_000_000_000_000n, // L1 data fee dominates
    });
    expect(fee.executionFeeWei).to.equal(100_000n * 1_000_000n);
    expect(fee.dataFeeWei).to.equal(5_000_000_000_000n);
    expect(fee.totalFeeWei).to.equal(100_000n * 1_000_000n + 5_000_000_000_000n);
  });

  it("computes Solana base + priority fees with ceil division", () => {
    const usage: SolanaFeeUsage = {
      kind: "solana-fee",
      signatures: 1,
      computeUnitLimit: 200_000,
      computeUnitPriceMicroLamports: 50_000n,
      rentLamports: 0n,
    };
    const fees = solanaFeeLamports(usage);
    expect(fees.baseLamports).to.equal(5000n);
    // ceil(200000 * 50000 / 1e6) = ceil(10_000_000_000 / 1e6) = 10_000
    expect(fees.priorityLamports).to.equal(10_000n);
    expect(fees.totalLamports).to.equal(15_000n);
  });

  it("rounds Bitcoin fee up to the next satoshi", () => {
    const usage: BitcoinVsizeUsage = {
      kind: "bitcoin-vsize",
      vsize: 172,
      weight: 685,
      totalSize: 253,
      strippedSize: 144,
    };
    expect(bitcoinFeeSats(usage, 10)).to.equal(1720n);
    expect(bitcoinFeeSats(usage, 2.5)).to.equal(430n);
  });

  it("converts token units to USD", () => {
    expect(weiToUsd(1_000_000_000_000_000_000n, 3000)).to.be.closeTo(3000, 1e-9);
    expect(lamportsToUsd(1_000_000_000n, 150)).to.be.closeTo(150, 1e-9);
    expect(satsToUsd(100_000_000n, 60000)).to.be.closeTo(60000, 1e-9);
  });
});
