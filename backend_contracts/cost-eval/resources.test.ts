import { expect } from "chai";

import { bitcoinTxSizes, calldataGas, calldataProfile } from "./resources.js";

// Reference vectors built independently (full segwit vs. legacy serialization
// counted byte-for-byte) so the parser is checked against the BIP141 weight rule.
const SEGWIT_TX =
  "0x02000000000101a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a10300000000fdffffff030000000000000000166a14abababababababababababababababababababab409c000000000000160014adadadadadadadadadadadadadadadadadadadad50c3000000000000160014cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd024730303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030302102111111111111111111111111111111111111111111111111111111111111111100000000";
const LEGACY_TX =
  "0x0200000001a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a10000000000fdffffff0150c3000000000000160014cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd00000000";

describe("cost-eval resource accounting", () => {
  it("computes Bitcoin weight/vsize for a segwit transaction", () => {
    expect(bitcoinTxSizes(SEGWIT_TX)).to.deep.equal({
      totalSize: 253,
      strippedSize: 144,
      weight: 685,
      vsize: 172,
    });
  });

  it("treats a legacy transaction as fully non-witness (vsize == size)", () => {
    const sizes = bitcoinTxSizes(LEGACY_TX);
    expect(sizes.totalSize).to.equal(82);
    expect(sizes.strippedSize).to.equal(82);
    expect(sizes.weight).to.equal(328);
    expect(sizes.vsize).to.equal(82);
  });

  it("rejects malformed transactions instead of returning garbage", () => {
    expect(() => bitcoinTxSizes("0x0200")).to.throw();
  });

  it("splits calldata into zero/non-zero bytes and prices intrinsic gas", () => {
    const profile = calldataProfile("0x00ff0010");
    expect(profile).to.deep.equal({ zeroBytes: 2, nonZeroBytes: 2 });
    expect(calldataGas(profile)).to.equal(2 * 4 + 2 * 16);
  });
});
