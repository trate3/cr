use anyhow::{bail, Context};
use ethers::{
    types::{Address, Signature},
    utils::hash_message,
};

use crate::types::{AuthPayload, SignRequest};

pub fn canonical_payload(req: &SignRequest) -> anyhow::Result<Vec<u8>> {
    let payload = AuthPayload {
        asset_contract: normalize_address_string(&req.asset_contract)?,
        encumbered_account: normalize_hex32(&req.encumbered_account)?,
        message: normalize_hex(&req.message)?,
        policy_encumbered_account: req
            .policy_encumbered_account
            .as_ref()
            .map(|enc| normalize_hex32(enc))
            .transpose()?,
        policy_message: req
            .policy_message
            .as_ref()
            .map(|m| normalize_hex(m))
            .transpose()?,
        policy_sign_index: req.policy_sign_index,
        policy_input_amount_sats: req.policy_input_amount_sats,
    };
    serde_json::to_vec(&payload).context("serialize canonical user payload")
}

pub fn recover_spender(req: &SignRequest) -> anyhow::Result<Address> {
    let payload = canonical_payload(req)?;
    let digest = hash_message(payload);
    let sig: Signature = req
        .user_signature
        .parse()
        .context("invalid user_signature")?;
    sig.recover(digest).context("recover EIP-191 signer")
}

pub fn normalize_address_string(input: &str) -> anyhow::Result<String> {
    let address: Address = input.parse().context("invalid address")?;
    Ok(format!("{address:?}").to_lowercase())
}

pub fn parse_hex_bytes(input: &str) -> anyhow::Result<Vec<u8>> {
    let stripped = input
        .trim()
        .strip_prefix("0x")
        .or_else(|| input.trim().strip_prefix("0X"))
        .unwrap_or(input.trim());
    if stripped.len() % 2 != 0 {
        bail!("hex string must have even length");
    }
    hex::decode(stripped).context("invalid hex")
}

pub fn normalize_hex(input: &str) -> anyhow::Result<String> {
    let b = parse_hex_bytes(input)?;
    Ok(format!("0x{}", hex::encode(b)))
}

pub fn normalize_hex32(input: &str) -> anyhow::Result<String> {
    let b = parse_hex_bytes(input)?;
    if b.len() != 32 {
        bail!("expected 32-byte hex value, got {} bytes", b.len());
    }
    Ok(format!("0x{}", hex::encode(b)))
}

pub fn parse_h256_bytes(input: &str) -> anyhow::Result<[u8; 32]> {
    let b = parse_hex_bytes(input)?;
    if b.len() != 32 {
        bail!("expected 32-byte hex value, got {} bytes", b.len());
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&b);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hex_bytes_accepts_either_prefix_and_trims() {
        let expected = vec![0xde, 0xad, 0xbe, 0xef];
        assert_eq!(parse_hex_bytes("0xdeadbeef").unwrap(), expected);
        assert_eq!(parse_hex_bytes("0Xdeadbeef").unwrap(), expected);
        assert_eq!(parse_hex_bytes("deadbeef").unwrap(), expected);
        assert_eq!(parse_hex_bytes("  0xdeadbeef  ").unwrap(), expected);
        assert_eq!(parse_hex_bytes("0x").unwrap(), Vec::<u8>::new());
    }

    #[test]
    fn parse_hex_bytes_rejects_odd_and_invalid() {
        assert!(parse_hex_bytes("0xabc").is_err());
        assert!(parse_hex_bytes("0xzz").is_err());
    }

    #[test]
    fn hex32_helpers_enforce_length() {
        let thirty_two = format!("0x{}", "11".repeat(32));
        assert_eq!(normalize_hex32(&thirty_two).unwrap(), thirty_two);
        assert_eq!(parse_h256_bytes(&thirty_two).unwrap(), [0x11u8; 32]);
        assert!(normalize_hex32("0x1122").is_err());
        assert!(parse_h256_bytes("0x1122").is_err());
    }

    #[test]
    fn normalize_address_string_lowercases_checksum() {
        let checksummed = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
        assert_eq!(
            normalize_address_string(checksummed).unwrap(),
            checksummed.to_lowercase()
        );
        assert!(normalize_address_string("not-an-address").is_err());
    }

    fn sign_request() -> SignRequest {
        SignRequest {
            asset_contract: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed".to_string(),
            encumbered_account: format!("0x{}", "aa".repeat(32)),
            message: "0xDEAD".to_string(),
            policy_encumbered_account: None,
            policy_message: None,
            policy_sign_index: None,
            policy_input_amount_sats: None,
            user_signature: String::new(),
        }
    }

    #[test]
    fn canonical_payload_is_deterministic_and_normalized() {
        let req = sign_request();
        let payload = canonical_payload(&req).unwrap();
        // Stable across calls so every node recovers the same signer.
        assert_eq!(payload, canonical_payload(&req).unwrap());
        let json = String::from_utf8(payload).unwrap();
        // Address and message are normalized to lowercase 0x form.
        assert!(json.contains("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"));
        assert!(json.contains("0xdead"));
        // Absent optional policy fields are omitted, not serialized as null.
        assert!(!json.contains("policy_"));
    }

    #[test]
    fn canonical_payload_includes_policy_fields_when_present() {
        let mut req = sign_request();
        req.policy_encumbered_account = Some(format!("0x{}", "bb".repeat(32)));
        req.policy_message = Some("0xBEEF".to_string());
        let json = String::from_utf8(canonical_payload(&req).unwrap()).unwrap();
        assert!(json.contains("policy_encumbered_account"));
        assert!(json.contains("0xbeef"));
    }
}
