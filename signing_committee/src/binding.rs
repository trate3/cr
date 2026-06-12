//! Binding between the on-chain `canSign` authorization and the payload the
//! committee actually signs.
//!
//! `canSign` authorizes `policy_message` for `policy_encumbered_account`, but the
//! MPC signs `message` with the key derived from `encumbered_account`. Those pairs
//! legitimately differ (an arbitrary key-derivation id vs. the on-chain account
//! id; an unsigned tx vs. the digest/sighash that is actually signed). Without a
//! verified relationship a caller can have a benign tx authorized while an
//! arbitrary one is signed, so this module re-derives the binding the committee
//! must enforce before contributing a signature share.

use anyhow::{bail, Context};
use elliptic_curve::sec1::ToEncodedPoint;
use ethers::utils::keccak256;
use ripemd::Ripemd160;
use sha2::{Digest, Sha256};

use crate::types::SignatureScheme;

/// On-chain encumbered-account id derived from a signing public key, matching each
/// bridge oracle's account representation:
/// - ed25519 (Solana): the 32-byte public key verbatim.
/// - eth-keccak/raw32 (EVM): `bytes32(uint160(address))` - address in the low 20 bytes.
/// - btc-sha256 (Bitcoin): `hash160(pubkey) ++ 12 zero bytes` - hash160 in the high 20 bytes.
pub fn account_id_for_signing(
    scheme: SignatureScheme,
    ecdsa_kind: &str,
    public_key: &[u8],
) -> anyhow::Result<[u8; 32]> {
    let mut out = [0u8; 32];
    match scheme {
        SignatureScheme::Ed25519 => {
            if public_key.len() != 32 {
                bail!(
                    "ed25519 public key must be 32 bytes, got {}",
                    public_key.len()
                );
            }
            out.copy_from_slice(public_key);
        }
        SignatureScheme::EcdsaSecp256k1 => match ecdsa_kind {
            "eth-keccak" | "raw32" => {
                out[12..32].copy_from_slice(&evm_address_from_sec1(public_key)?);
            }
            "btc-sha256" => {
                out[0..20].copy_from_slice(&btc_hash160_from_sec1(public_key)?);
            }
            other => bail!("unsupported ECDSA signature kind for account binding: {other}"),
        },
    }
    Ok(out)
}

fn evm_address_from_sec1(sec1: &[u8]) -> anyhow::Result<[u8; 20]> {
    let vk = k256::ecdsa::VerifyingKey::from_sec1_bytes(sec1).context("parse sec1 public key")?;
    let point = vk.as_affine().to_encoded_point(false);
    let hash = keccak256(&point.as_bytes()[1..]); // strip the 0x04 prefix
    let mut out = [0u8; 20];
    out.copy_from_slice(&hash[12..]);
    Ok(out)
}

fn btc_hash160_from_sec1(sec1: &[u8]) -> anyhow::Result<[u8; 20]> {
    // The derived key material is the 33-byte compressed sec1 public key; the
    // Bitcoin account id is ripemd160(sha256(compressed_pubkey)) over exactly those
    // bytes, matching the client's hash160(encPubkey).
    if sec1.len() != 33 || (sec1[0] != 0x02 && sec1[0] != 0x03) {
        bail!("expected a 33-byte compressed secp256k1 public key");
    }
    let sha = Sha256::digest(sec1);
    let rip = Ripemd160::digest(sha);
    let mut out = [0u8; 20];
    out.copy_from_slice(&rip);
    Ok(out)
}

/// BIP143 SIGHASH_ALL "midstate" - `sha256(preimage)` - for the P2WPKH input at
/// `sign_index` of `unsigned_tx`. The committee signs `sha256(midstate)`, so the
/// requested `message` must equal this value to be bound to the authorized tx.
///
/// `hash_prevouts`/`hash_sequence`/`hash_outputs` are taken from the parsed
/// `unsigned_tx`, so the signed digest is bound to that transaction's inputs and
/// outputs. The scriptCode is fixed to the signer's P2WPKH program. `input_amount`
/// is the only caller-supplied field; a wrong value yields a signature Bitcoin
/// consensus rejects, so it cannot be used to redirect funds.
pub fn bitcoin_sighash_midstate(
    unsigned_tx: &[u8],
    sign_index: usize,
    input_amount: u64,
    signer_hash160: &[u8; 20],
) -> anyhow::Result<[u8; 32]> {
    let tx = parse_unsigned_tx(unsigned_tx)?;
    let input = tx
        .inputs
        .get(sign_index)
        .with_context(|| format!("sign_index {sign_index} out of range ({} inputs)", tx.inputs.len()))?;

    let mut prevouts = Vec::with_capacity(tx.inputs.len() * 36);
    let mut sequences = Vec::with_capacity(tx.inputs.len() * 4);
    for inp in &tx.inputs {
        prevouts.extend_from_slice(&inp.outpoint);
        sequences.extend_from_slice(&inp.sequence);
    }

    let mut pre = Vec::with_capacity(156 + 26);
    pre.extend_from_slice(&tx.version);
    pre.extend_from_slice(&double_sha256(&prevouts));
    pre.extend_from_slice(&double_sha256(&sequences));
    pre.extend_from_slice(&input.outpoint);
    // P2WPKH scriptCode: OP_DUP OP_HASH160 <20> {hash160} OP_EQUALVERIFY OP_CHECKSIG
    pre.extend_from_slice(&[0x19, 0x76, 0xa9, 0x14]);
    pre.extend_from_slice(signer_hash160);
    pre.extend_from_slice(&[0x88, 0xac]);
    pre.extend_from_slice(&input_amount.to_le_bytes());
    pre.extend_from_slice(&input.sequence);
    pre.extend_from_slice(&double_sha256(&tx.outputs));
    pre.extend_from_slice(&tx.locktime);
    pre.extend_from_slice(&1u32.to_le_bytes()); // SIGHASH_ALL

    Ok(Sha256::digest(&pre).into())
}

struct TxInput {
    outpoint: [u8; 36],
    sequence: [u8; 4],
}

struct ParsedTx {
    version: [u8; 4],
    inputs: Vec<TxInput>,
    /// Concatenated output serializations (value ++ varint(scriptLen) ++ script),
    /// with no count prefix - exactly the preimage `hashOutputs` source.
    outputs: Vec<u8>,
    locktime: [u8; 4],
}

/// Parse a legacy or BIP144 segwit-serialized transaction. Witness data is read
/// past but not retained. All reads are bounds-checked; malformed input errors
/// rather than panics.
fn parse_unsigned_tx(data: &[u8]) -> anyhow::Result<ParsedTx> {
    let mut c = Cursor::new(data);
    let version = c.take_array::<4>()?;

    let mut has_witness = false;
    if c.peek()? == 0x00 {
        // SegWit marker; flag must follow and be non-zero.
        c.skip(1)?;
        let flag = c.take()?;
        if flag == 0x00 {
            bail!("invalid segwit flag 0x00");
        }
        has_witness = true;
    }

    let num_inputs = c.read_varint()? as usize;
    if num_inputs == 0 {
        bail!("transaction has no inputs");
    }
    let mut inputs = Vec::with_capacity(num_inputs);
    for _ in 0..num_inputs {
        let outpoint = c.take_array::<36>()?;
        let script_len = c.read_varint()? as usize;
        c.skip(script_len)?;
        let sequence = c.take_array::<4>()?;
        inputs.push(TxInput { outpoint, sequence });
    }

    let num_outputs = c.read_varint()? as usize;
    if num_outputs == 0 {
        bail!("transaction has no outputs");
    }
    let outputs_start = c.pos;
    for _ in 0..num_outputs {
        c.skip(8)?; // value
        let script_len = c.read_varint()? as usize;
        c.skip(script_len)?;
    }
    let outputs = data[outputs_start..c.pos].to_vec();

    if has_witness {
        for _ in 0..num_inputs {
            let items = c.read_varint()? as usize;
            for _ in 0..items {
                let item_len = c.read_varint()? as usize;
                c.skip(item_len)?;
            }
        }
    }

    let locktime = c.take_array::<4>()?;
    Ok(ParsedTx {
        version,
        inputs,
        outputs,
        locktime,
    })
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len() - self.pos
    }

    fn peek(&self) -> anyhow::Result<u8> {
        self.data.get(self.pos).copied().context("unexpected end of transaction")
    }

    fn take(&mut self) -> anyhow::Result<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Ok(b)
    }

    fn skip(&mut self, n: usize) -> anyhow::Result<()> {
        if n > self.remaining() {
            bail!("unexpected end of transaction");
        }
        self.pos += n;
        Ok(())
    }

    fn take_array<const N: usize>(&mut self) -> anyhow::Result<[u8; N]> {
        if N > self.remaining() {
            bail!("unexpected end of transaction");
        }
        let mut out = [0u8; N];
        out.copy_from_slice(&self.data[self.pos..self.pos + N]);
        self.pos += N;
        Ok(out)
    }

    fn read_varint(&mut self) -> anyhow::Result<u64> {
        let first = self.take()?;
        Ok(match first {
            0xfd => u64::from(u16::from_le_bytes(self.take_array::<2>()?)),
            0xfe => u64::from(u32::from_le_bytes(self.take_array::<4>()?)),
            0xff => u64::from_le_bytes(self.take_array::<8>()?),
            n => u64::from(n),
        })
    }
}

fn double_sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(Sha256::digest(data)).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Reference vectors generated from backend_contracts/scripts/bitcoin/tx-helpers.ts
    // (bip143P2wpkhPreimageMulti) via ethers, so the Rust reconstruction is checked
    // against the canonical client-side BIP143 implementation.
    const ENC_PUBKEY: &str = "021111111111111111111111111111111111111111111111111111111111111111";
    const ENC_HASH160: &str = "adfce54f529b2154e3c361bbe3f7d41db0635717";

    fn unhex(s: &str) -> Vec<u8> {
        hex::decode(s.trim_start_matches("0x")).unwrap()
    }

    #[test]
    fn btc_hash160_matches_reference() {
        let h = btc_hash160_from_sec1(&unhex(ENC_PUBKEY)).unwrap();
        assert_eq!(hex::encode(h), ENC_HASH160);
    }

    #[test]
    fn account_id_btc_left_aligns_hash160() {
        let id = account_id_for_signing(
            SignatureScheme::EcdsaSecp256k1,
            "btc-sha256",
            &unhex(ENC_PUBKEY),
        )
        .unwrap();
        assert_eq!(hex::encode(&id[0..20]), ENC_HASH160);
        assert_eq!(&id[20..32], &[0u8; 12]);
    }

    #[test]
    fn account_id_evm_right_aligns_address() {
        // Public key for private key = 1 (secp256k1 generator), address is well-known.
        let pk = unhex("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
        let id = account_id_for_signing(SignatureScheme::EcdsaSecp256k1, "eth-keccak", &pk).unwrap();
        assert_eq!(&id[0..12], &[0u8; 12]);
        assert_eq!(
            hex::encode(&id[12..32]),
            "7e5f4552091a69125d5dfcb7b8c2659029395bdf"
        );
    }

    #[test]
    fn account_id_ed25519_is_pubkey() {
        let pk = [0x42u8; 32];
        let id = account_id_for_signing(SignatureScheme::Ed25519, "", &pk).unwrap();
        assert_eq!(id, pk);
    }

    #[test]
    fn bitcoin_sighash_single_input_matches_reference() {
        let unsigned = unhex("0x02000000000101a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a10300000000fdffffff030000000000000000166a14abababababababababababababababababababab409c000000000000160014adfce54f529b2154e3c361bbe3f7d41db063571750c3000000000000160014cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd02033045aa2102111111111111111111111111111111111111111111111111111111111111111100000000");
        let mut h160 = [0u8; 20];
        h160.copy_from_slice(&unhex(ENC_HASH160));
        let midstate = bitcoin_sighash_midstate(&unsigned, 0, 99000, &h160).unwrap();
        assert_eq!(
            hex::encode(midstate),
            "0d2b246e5e17acaff94f838526a7f0c6a9c16b5cc7c276d7cea58aeee67dee50"
        );
    }

    #[test]
    fn bitcoin_sighash_multi_input_matches_reference() {
        let unsigned = unhex("0x02000000000102a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a10300000000fdffffffb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b20700000000fdffffff030000000000000000166a14abababababababababababababababababababab409c000000000000160014adfce54f529b2154e3c361bbe3f7d41db063571750c3000000000000160014cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd02033045aa2102111111111111111111111111111111111111111111111111111111111111111102033045bb2102111111111111111111111111111111111111111111111111111111111111111100000000");
        let mut h160 = [0u8; 20];
        h160.copy_from_slice(&unhex(ENC_HASH160));
        let midstate = bitcoin_sighash_midstate(&unsigned, 1, 123456, &h160).unwrap();
        assert_eq!(
            hex::encode(midstate),
            "55bc51c85e730db3a6696826360f18eccdada532635035ec0dcb907562766dcf"
        );
    }

    #[test]
    fn bitcoin_sighash_rejects_out_of_range_index() {
        let unsigned = unhex("0x02000000000101a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a10300000000fdffffff030000000000000000166a14abababababababababababababababababababab409c000000000000160014adfce54f529b2154e3c361bbe3f7d41db063571750c3000000000000160014cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd02033045aa2102111111111111111111111111111111111111111111111111111111111111111100000000");
        let mut h160 = [0u8; 20];
        h160.copy_from_slice(&unhex(ENC_HASH160));
        assert!(bitcoin_sighash_midstate(&unsigned, 5, 99000, &h160).is_err());
    }

    #[test]
    fn parse_unsigned_tx_rejects_truncation() {
        assert!(parse_unsigned_tx(&[0x02, 0x00, 0x00]).is_err());
    }
}
