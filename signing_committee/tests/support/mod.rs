//! E2E test helpers: process lifecycle, readiness polling, contract calls, HTTP.
//! No product assertions here; those live in the test itself.

use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};

use anyhow::{bail, Context};
use ethers::{
    contract::abigen,
    middleware::SignerMiddleware,
    providers::{Http, Middleware, Provider},
    signers::{LocalWallet, Signer},
    types::{Address, Bytes, H256},
    utils::hash_message,
};
use serde_json::{json, Value};

/// Public anvil/hardhat dev keys for the `test test ... junk` mnemonic, accounts
/// 0..=3: deployer/admins 0-2, spender at index 3.
pub const DEV_KEYS: [&str; 4] = [
    "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];

abigen!(
    Bootstrap,
    r#"[
        function registerMember(bytes32 id, string endpoint, bytes32 bootstrapPubKey, bytes32 clientAuthPubKey, bytes attestation)
        function closeRegistration()
        function completeBootstrap()
    ]"#
);

abigen!(
    AttestationVerifier,
    r#"[
        function attestationDigest(address bootstrap, bytes32 id, address admin, string endpoint, bytes32 bootstrapPubKey, bytes32 clientAuthPubKey) view returns (bytes32)
    ]"#
);

abigen!(
    MockAsset,
    r#"[ function setAllowed(address spender, bytes32 encAccount, bool allowed) ]"#
);

pub type SignerClient = SignerMiddleware<Provider<Http>, LocalWallet>;

/// Kills the child process (and waits for it) when dropped.
pub struct ChildGuard {
    name: String,
    child: Child,
}

impl ChildGuard {
    pub fn spawn(name: &str, cmd: &mut Command) -> anyhow::Result<Self> {
        let child = cmd.spawn().with_context(|| format!("spawn {name}"))?;
        Ok(Self {
            name: name.to_string(),
            child,
        })
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl std::fmt::Debug for ChildGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ChildGuard({})", self.name)
    }
}

/// Resolves a Foundry tool (anvil/forge), preferring `$PATH` then
/// `~/.foundry/bin`.
pub fn foundry_bin(name: &str) -> PathBuf {
    if let Ok(path) = which(name) {
        return path;
    }
    if let Some(home) = std::env::var_os("HOME") {
        let candidate = PathBuf::from(home).join(".foundry/bin").join(name);
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from(name)
}

fn which(name: &str) -> anyhow::Result<PathBuf> {
    let paths = std::env::var_os("PATH").context("no PATH")?;
    for dir in std::env::split_paths(&paths) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    bail!("{name} not found on PATH")
}

/// Redirects a child's stdout/stderr into `dir/<name>.log`.
pub fn log_file(dir: &Path, name: &str) -> anyhow::Result<std::fs::File> {
    std::fs::File::create(dir.join(format!("{name}.log"))).context("create log file")
}

pub fn child_stdio(file: std::fs::File) -> (Stdio, Stdio) {
    let err = file.try_clone().expect("clone log file handle");
    (Stdio::from(file), Stdio::from(err))
}

/// 32-byte big-endian encoding of a small integer.
pub fn h256_from_u64(value: u64) -> H256 {
    let mut bytes = [0u8; 32];
    bytes[24..].copy_from_slice(&value.to_be_bytes());
    H256::from(bytes)
}

pub fn wallet(key: &str, chain_id: u64) -> anyhow::Result<LocalWallet> {
    Ok(key
        .parse::<LocalWallet>()
        .context("parse dev key")?
        .with_chain_id(chain_id))
}

/// Polls until the anvil JSON-RPC answers `eth_chainId`, returning the provider.
pub async fn wait_for_rpc(rpc_url: &str) -> anyhow::Result<Provider<Http>> {
    let provider = Provider::<Http>::try_from(rpc_url).context("provider")?;
    for _ in 0..240 {
        if provider.get_chainid().await.is_ok() {
            return Ok(provider);
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    bail!("anvil RPC did not become ready at {rpc_url}")
}

/// Polls a committee node's `/healthz` until it returns a success status.
pub async fn wait_for_health(client: &reqwest::Client, base_url: &str) -> anyhow::Result<()> {
    for _ in 0..240 {
        if let Ok(resp) = client
            .get(format!("{base_url}/healthz"))
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            if resp.status().is_success() {
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    bail!("committee node did not become healthy at {base_url}")
}

/// POSTs JSON and returns `(status, body)`; the body is parsed leniently so
/// error responses (which are also JSON) are available to assertions.
pub async fn post_json(
    client: &reqwest::Client,
    url: &str,
    body: Value,
) -> anyhow::Result<(reqwest::StatusCode, Value)> {
    let resp = client
        .post(url)
        .json(&body)
        .timeout(Duration::from_secs(600))
        .send()
        .await
        .with_context(|| format!("POST {url}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    Ok((status, value))
}

/// Builds a `/v1/sign` body, signing the canonical payload as the service
/// re-derives it: EIP-191 over `{asset_contract, encumbered_account, message}`
/// JSON, asset lowercased.
pub fn sign_request_body(
    spender: &LocalWallet,
    asset: Address,
    enc: H256,
    message: &str,
) -> anyhow::Result<Value> {
    let asset_lc = format!("{asset:?}").to_lowercase();
    let enc_hex = format!("{enc:?}");
    let canonical = json!({
        "asset_contract": asset_lc,
        "encumbered_account": enc_hex,
        "message": message,
    });
    // serde_json sorts keys alphabetically, matching service struct field order
    // (asset_contract < encumbered_account < message).
    let canonical_bytes = serde_json::to_vec(&canonical)?;
    let signature = spender
        .sign_hash(hash_message(&canonical_bytes))
        .context("sign canonical payload")?;
    Ok(json!({
        "asset_contract": asset_lc,
        "encumbered_account": enc_hex,
        "message": message,
        "user_signature": format!("0x{}", hex::encode(signature.to_vec())),
    }))
}

pub fn attestation_bytes(admin: &LocalWallet, digest: [u8; 32]) -> anyhow::Result<Bytes> {
    let signature = admin
        .sign_hash(H256::from(digest))
        .context("sign attestation digest")?;
    Ok(Bytes::from(signature.to_vec()))
}

/// Verifies a committee Ed25519 signature in-process.
pub fn verify_ed25519(
    public_key_hex: &str,
    signature_hex: &str,
    message_hex: &str,
) -> anyhow::Result<()> {
    use threshold_signatures::{
        frost_core::{Signature, VerifyingKey},
        frost_ed25519::Ed25519Sha512,
    };
    let public_key = decode_hex(public_key_hex)?;
    let signature = decode_hex(signature_hex)?;
    let message = decode_hex(message_hex)?;
    let vk = VerifyingKey::<Ed25519Sha512>::deserialize(&public_key)
        .map_err(|e| anyhow::anyhow!("deserialize Ed25519 verifying key: {e:?}"))?;
    let sig = Signature::<Ed25519Sha512>::deserialize(&signature)
        .map_err(|e| anyhow::anyhow!("deserialize Ed25519 signature: {e:?}"))?;
    vk.verify(&message, &sig)
        .map_err(|e| anyhow::anyhow!("verify Ed25519 signature: {e:?}"))
}

pub fn decode_hex(input: &str) -> anyhow::Result<Vec<u8>> {
    let s = input.trim().strip_prefix("0x").unwrap_or(input.trim());
    hex::decode(s).context("decode hex")
}

pub fn signer_client(
    provider: &Provider<Http>,
    wallet: LocalWallet,
) -> std::sync::Arc<SignerClient> {
    std::sync::Arc::new(SignerMiddleware::new(provider.clone(), wallet))
}
