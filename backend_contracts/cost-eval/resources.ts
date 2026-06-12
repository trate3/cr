// Deterministic resource accounting: parse raw transactions into the units each
// chain charges for. No network access - these are pure functions of the bytes.

function toBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) {
    throw new Error("hex string must have even length");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

class ByteCursor {
  pos = 0;
  constructor(private readonly data: Uint8Array) {}

  get remaining(): number {
    return this.data.length - this.pos;
  }

  skip(n: number): void {
    if (n > this.remaining) {
      throw new Error("unexpected end of transaction");
    }
    this.pos += n;
  }

  readU8(): number {
    if (this.remaining < 1) {
      throw new Error("unexpected end of transaction");
    }
    return this.data[this.pos++];
  }

  peekU8(): number {
    if (this.remaining < 1) {
      throw new Error("unexpected end of transaction");
    }
    return this.data[this.pos];
  }

  readVarInt(): number {
    const first = this.readU8();
    if (first < 0xfd) return first;
    let bytes: number;
    if (first === 0xfd) bytes = 2;
    else if (first === 0xfe) bytes = 4;
    else bytes = 8;
    let value = 0;
    for (let i = 0; i < bytes; i++) {
      value += this.readU8() * 2 ** (8 * i);
    }
    return value;
  }
}

export interface BitcoinTxSizes {
  totalSize: number;
  strippedSize: number;
  weight: number;
  vsize: number;
}

/**
 * Compute base/total size, weight, and vsize (BIP141) from a raw Bitcoin
 * transaction. `weight = strippedSize*3 + totalSize`, `vsize = ceil(weight/4)`.
 */
export function bitcoinTxSizes(rawTx: string): BitcoinTxSizes {
  const data = toBytes(rawTx);
  const totalSize = data.length;
  const c = new ByteCursor(data);

  c.skip(4); // version
  let segwit = false;
  if (c.peekU8() === 0x00) {
    c.skip(1); // marker
    const flag = c.readU8();
    if (flag === 0x00) {
      throw new Error("invalid segwit flag 0x00");
    }
    segwit = true;
  }

  const numInputs = c.readVarInt();
  if (numInputs === 0) {
    throw new Error("transaction has no inputs");
  }
  for (let i = 0; i < numInputs; i++) {
    c.skip(36); // outpoint
    c.skip(c.readVarInt()); // scriptSig (empty for segwit inputs)
    c.skip(4); // sequence
  }

  const numOutputs = c.readVarInt();
  for (let i = 0; i < numOutputs; i++) {
    c.skip(8); // value
    c.skip(c.readVarInt()); // scriptPubKey
  }

  let witnessBytes = 0;
  if (segwit) {
    const witnessStart = c.pos;
    for (let i = 0; i < numInputs; i++) {
      const items = c.readVarInt();
      for (let j = 0; j < items; j++) {
        c.skip(c.readVarInt());
      }
    }
    witnessBytes = c.pos - witnessStart;
  }
  c.skip(4); // locktime

  // strippedSize is the legacy serialization: no marker/flag (2 bytes) and no witness.
  const strippedSize = segwit ? totalSize - 2 - witnessBytes : totalSize;
  const weight = strippedSize * 3 + totalSize;
  const vsize = Math.ceil(weight / 4);
  return { totalSize, strippedSize, weight, vsize };
}

export interface CalldataProfile {
  zeroBytes: number;
  nonZeroBytes: number;
}

/** Count zero/non-zero bytes in calldata; the split drives EVM and rollup data fees. */
export function calldataProfile(data: string): CalldataProfile {
  const bytes = toBytes(data);
  let zeroBytes = 0;
  for (const b of bytes) {
    if (b === 0) zeroBytes++;
  }
  return { zeroBytes, nonZeroBytes: bytes.length - zeroBytes };
}

/** Post-Istanbul intrinsic calldata gas: 4 per zero byte, 16 per non-zero byte. */
export function calldataGas(profile: CalldataProfile): number {
  return profile.zeroBytes * 4 + profile.nonZeroBytes * 16;
}
