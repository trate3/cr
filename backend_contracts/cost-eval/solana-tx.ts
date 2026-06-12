// Minimal Solana v0 message/transaction builders, self-contained in the cost-eval
// folder so the harness can construct contract-accepted deposit/withdrawal txs
// without depending on the test suite. Mirrors the wire format the on-chain
// SolanaTransactionLib decodes.

import { ethers } from "ethers";

function hex(bytes: number[] | Uint8Array): string {
  return ethers.hexlify(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
}

function concat(parts: string[]): string {
  return ethers.concat(parts);
}

export function shortvec(value: number): string {
  const out: number[] = [];
  let n = value;
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if (n === 0) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return hex(out);
}

function u32le(value: number): string {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, true);
  return hex(out);
}

function u64le(value: bigint): string {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return hex(out);
}

export function pk(byte: number): string {
  return "0x" + byte.toString(16).padStart(2, "0").repeat(32);
}

const SYSTEM_PROGRAM_ID = pk(0);
const MEMO_PROGRAM_ID = "0x054a535a992921064d24e87160da387c7c35b5ddbc92bb81e41fa8404105448d";
const SYSVAR_RECENT_BLOCKHASHES_ID =
  "0x06a7d517192c568ee08a845f73d29788cf035c3145b21ab344d8062ea9400000";

function ix(programIdIndex: number, accounts: number[], data: string): string {
  return concat([
    hex([programIdIndex]),
    shortvec(accounts.length),
    hex(accounts),
    shortvec(ethers.getBytes(data).length),
    data,
  ]);
}

interface V0MessageOpts {
  numRequiredSignatures: number;
  numReadonlyUnsignedAccounts: number;
  accountKeys: string[];
  recentBlockhash: string;
  instructions: string[];
}

function v0Message(opts: V0MessageOpts): string {
  return concat([
    "0x80",
    hex([opts.numRequiredSignatures, 0, opts.numReadonlyUnsignedAccounts]),
    shortvec(opts.accountKeys.length),
    ...opts.accountKeys,
    opts.recentBlockhash,
    shortvec(opts.instructions.length),
    ...opts.instructions,
    shortvec(0),
  ]);
}

export function signV0(message: string, seed = 0xa0): string {
  const signature = "0x" + (seed & 0xff).toString(16).padStart(2, "0").repeat(64);
  return concat([shortvec(1), signature, message]);
}

export function primarySig(signedTx: string): string {
  return ethers.hexlify(ethers.getBytes(signedTx).slice(1, 65));
}

export function solanaProof(signedTx: string): string {
  return ethers.AbiCoder.defaultAbiCoder().encode(["bytes"], [primarySig(signedTx)]);
}

function transferData(lamports: bigint): string {
  return concat([u32le(2), u64le(lamports)]);
}

function memoAddressData(account: string): string {
  return ethers.hexlify(ethers.toUtf8Bytes(account.slice(2).toLowerCase()));
}

function advanceNonceData(): string {
  return u32le(4);
}

export function depositMessage(
  sender: string,
  depositor: string,
  encAccount: string,
  amount: bigint,
  blockhash = pk(9),
): string {
  return v0Message({
    numRequiredSignatures: 1,
    numReadonlyUnsignedAccounts: 2,
    accountKeys: [depositor, encAccount, SYSTEM_PROGRAM_ID, MEMO_PROGRAM_ID],
    recentBlockhash: blockhash,
    instructions: [ix(2, [0, 1], transferData(amount)), ix(3, [], memoAddressData(sender))],
  });
}

export function withdrawalMessage(args: {
  spender: string;
  primary: string;
  nonceAccount: string;
  recipient: string;
  nonce: string;
  amount: bigint;
}): string {
  return v0Message({
    numRequiredSignatures: 1,
    numReadonlyUnsignedAccounts: 3,
    accountKeys: [
      args.primary,
      args.nonceAccount,
      args.recipient,
      SYSTEM_PROGRAM_ID,
      SYSVAR_RECENT_BLOCKHASHES_ID,
      MEMO_PROGRAM_ID,
    ],
    recentBlockhash: args.nonce,
    instructions: [
      ix(3, [1, 4, 0], advanceNonceData()),
      ix(3, [0, 2], transferData(args.amount)),
      ix(5, [], memoAddressData(args.spender)),
    ],
  });
}
