//! End-to-end committee integration test: boots anvil, deploys bootstrap + mock
//! assets via `forge script`, registers a 3-member committee, runs the live DKG,
//! then asserts signing behavior over HTTP for both schemes.
//!
//! `#[ignore]` (spawns anvil/forge/3 nodes); run `cargo test --test e2e_committee
//! -- --ignored` or `make e2e`.

mod support;

use std::{process::Command, sync::Arc, time::Duration};

use anyhow::Context;
use ethers::{
    providers::{Http, Provider},
    signers::Signer,
    types::{Address, H256},
};
use serde_json::{json, Value};

use support::{
    attestation_bytes, child_stdio, foundry_bin, h256_from_u64, log_file, post_json,
    sign_request_body, signer_client, verify_ed25519, wait_for_health, wait_for_rpc, wallet,
    AttestationVerifier, Bootstrap, ChildGuard, MockAsset, DEV_KEYS,
};

const COMMITTEE_SIZE: usize = 3;
const THRESHOLD: u64 = 2;
const CHAIN_ID: u64 = 31337;
const ANVIL_PORT: u16 = 18545;
const BASE_PORT: u16 = 18080;
const MNEMONIC: &str = "test test test test test test test test test test test junk";
/// Raw bytes of "hello-ed25519"; Ed25519 assets sign the message verbatim.
const ED25519_MESSAGE: &str = "0x68656c6c6f2d65643235353139";

struct Deployment {
    bootstrap: Address,
    verifier: Address,
    ecdsa_asset: Address,
    ed25519_asset: Address,
}

fn node_url(index: usize) -> String {
    format!("http://127.0.0.1:{}", BASE_PORT as usize + index)
}

#[tokio::test]
#[ignore = "heavy e2e: spawns anvil + forge + committee nodes; run with --ignored"]
async fn committee_signs_and_enforces_policy_for_both_schemes() -> anyhow::Result<()> {
    let manifest_dir = env!("CARGO_MANIFEST_DIR");
    let bin = env!("CARGO_BIN_EXE_crossroads-near-mpc-committee");
    let work = tempfile::tempdir().context("create work dir")?;

    // anvil
    let rpc_url = format!("http://127.0.0.1:{ANVIL_PORT}");
    let (anvil_out, anvil_err) = child_stdio(log_file(work.path(), "anvil")?);
    let _anvil = ChildGuard::spawn(
        "anvil",
        Command::new(foundry_bin("anvil"))
            .args([
                "--host",
                "127.0.0.1",
                "--port",
                &ANVIL_PORT.to_string(),
                "--chain-id",
                &CHAIN_ID.to_string(),
                "--mnemonic",
                MNEMONIC,
                "--silent",
            ])
            .stdout(anvil_out)
            .stderr(anvil_err),
    )?;
    let provider = wait_for_rpc(&rpc_url).await?;

    // deploy bootstrap + mock assets via forge
    let deployment = deploy(manifest_dir, &rpc_url, work.path())?;

    // register a 3-member committee, then finalize bootstrap
    register_committee(&provider, &deployment).await?;

    // start the committee nodes
    let mut nodes = Vec::new();
    for (i, &admin_key) in DEV_KEYS.iter().enumerate().take(COMMITTEE_SIZE) {
        let node_dir = work.path().join(format!("node-{}", i + 1));
        std::fs::create_dir_all(&node_dir)?;
        let (out, err) = child_stdio(log_file(&node_dir, "service")?);
        let guard = ChildGuard::spawn(
            &format!("node-{}", i + 1),
            Command::new(bin)
                .env(
                    "COMMITTEE_LISTEN",
                    format!("127.0.0.1:{}", BASE_PORT as usize + i),
                )
                .env(
                    "COMMITTEE_SELF_MEMBER_ID",
                    format!("{:?}", h256_from_u64(i as u64 + 1)),
                )
                .env("EVM_RPC_URL", &rpc_url)
                .env("BOOTSTRAP_CONTRACT", format!("{:?}", deployment.bootstrap))
                .env("ECDSA_ROOT_SHARE_FILE", node_dir.join("root-ecdsa.json"))
                .env(
                    "ED25519_ROOT_SHARE_FILE",
                    node_dir.join("root-ed25519.json"),
                )
                .env("ADMIN_PRIVATE_KEY", admin_key)
                .env("ECDSA_SIGNATURE_KIND", "raw32")
                .env("RUST_LOG", "info")
                .stdout(out)
                .stderr(err),
        )?;
        nodes.push(guard);
    }

    let http = reqwest::Client::new();
    for i in 0..COMMITTEE_SIZE {
        wait_for_health(&http, &node_url(i)).await?;
    }

    // bootstrap the ECDSA and Ed25519 roots across the live committee
    for i in 0..THRESHOLD as usize {
        let (status, body) = post_json(
            &http,
            &format!("{}/v1/bootstrap/init", node_url(i)),
            json!({}),
        )
        .await?;
        assert_eq!(status, 200, "bootstrap/init on node {i} failed: {body}");
    }
    let status = get_json(&http, &format!("{}/v1/bootstrap/status", node_url(0))).await?;
    let schemes = status["schemes"].as_array().context("schemes array")?;
    assert_eq!(
        schemes.len(),
        2,
        "expected ecdsa + ed25519 schemes: {status}"
    );
    for scheme in schemes {
        assert_eq!(
            scheme["initialized"],
            json!(true),
            "scheme not initialized: {scheme}"
        );
        assert_eq!(
            scheme["root_record_active"],
            json!(true),
            "root record not active on chain: {scheme}"
        );
    }

    // configure asset-specific account access
    let spender = wallet(DEV_KEYS[3], CHAIN_ID)?;
    let spender_addr = spender.address();
    let enc_a = h256_from_u64(0xA11CE);
    let enc_b = h256_from_u64(0xB0B);
    set_allowed(&provider, deployment.ecdsa_asset, spender_addr, enc_a).await?;
    set_allowed(&provider, deployment.ed25519_asset, spender_addr, enc_b).await?;

    // derived keys differ per encumbered account
    let derived_a = derived_key(&http, &node_url(0), deployment.ecdsa_asset, enc_a).await?;
    let derived_b = derived_key(&http, &node_url(0), deployment.ecdsa_asset, enc_b).await?;
    assert_ne!(
        derived_a, derived_b,
        "derived ECDSA keys must differ between encumbered accounts"
    );

    let ecdsa_message = format!("{:?}", ethers::utils::hash_message("Hello world"));
    let spender_lc = format!("{spender_addr:?}").to_lowercase();

    // ECDSA: allowed request succeeds
    let (status, body) = post_sign(
        &http,
        &spender,
        deployment.ecdsa_asset,
        enc_a,
        &ecdsa_message,
    )
    .await?;
    assert_eq!(status, 200, "allowed ECDSA sign rejected: {body}");
    assert_eq!(body["scheme"], json!("ecdsa-secp256k1"), "{body}");
    assert_eq!(body["signature_kind"], json!("raw32"), "{body}");
    assert_eq!(
        body["spender"].as_str().map(str::to_lowercase),
        Some(spender_lc.clone()),
        "{body}"
    );

    // ECDSA: denied for the account owned by the Ed25519 asset
    let (status, body) = post_sign(
        &http,
        &spender,
        deployment.ecdsa_asset,
        enc_b,
        &ecdsa_message,
    )
    .await?;
    assert_eq!(
        status, 403,
        "ECDSA sign should be denied for disallowed account: {body}"
    );
    assert!(
        body["error"]
            .as_str()
            .unwrap_or_default()
            .contains("canSign returned false"),
        "unexpected denial error: {body}"
    );

    // Ed25519: allowed request succeeds and verifies
    let (status, body) = post_sign(
        &http,
        &spender,
        deployment.ed25519_asset,
        enc_b,
        ED25519_MESSAGE,
    )
    .await?;
    assert_eq!(status, 200, "allowed Ed25519 sign rejected: {body}");
    assert_eq!(body["scheme"], json!("ed25519"), "{body}");
    assert_eq!(
        body["signature_kind"],
        json!("ed25519-rfc8032-raw"),
        "{body}"
    );
    verify_ed25519(
        body["public_key"].as_str().context("public_key")?,
        body["signature"].as_str().context("signature")?,
        ED25519_MESSAGE,
    )
    .context("committee Ed25519 signature failed verification")?;

    // Ed25519: denied for the account owned by the ECDSA asset
    let (status, body) = post_sign(
        &http,
        &spender,
        deployment.ed25519_asset,
        enc_a,
        ED25519_MESSAGE,
    )
    .await?;
    assert_eq!(
        status, 403,
        "Ed25519 sign should be denied for disallowed account: {body}"
    );

    Ok(())
}

fn deploy(
    manifest_dir: &str,
    rpc_url: &str,
    work_dir: &std::path::Path,
) -> anyhow::Result<Deployment> {
    // foundry.toml fs_permissions only grant `./tmp`, so vm.writeJson output
    // (the deployment file) must live there.
    let tmp_dir = std::path::Path::new(manifest_dir).join("tmp");
    std::fs::create_dir_all(&tmp_dir).context("create tmp dir")?;
    let deployment_path = tmp_dir.join("e2e-committee-deployment.json");
    let forge_log = work_dir.join("forge.log");
    let deployer = wallet(DEV_KEYS[0], CHAIN_ID)?;
    let (forge_out, forge_err) = child_stdio(std::fs::File::create(&forge_log)?);
    let status = Command::new(foundry_bin("forge"))
        .current_dir(manifest_dir)
        .args([
            "script",
            "script/E2EDeploy.s.sol:E2EDeploy",
            "--rpc-url",
            rpc_url,
            "--broadcast",
            "--private-key",
            DEV_KEYS[0],
            "-q",
        ])
        .env("DEPLOYER_ADDRESS", format!("{:?}", deployer.address()))
        .env("COMMITTEE_THRESHOLD", THRESHOLD.to_string())
        .env("DEPLOYMENT_PATH", &deployment_path)
        .stdout(forge_out)
        .stderr(forge_err)
        .status()
        .context("run forge script")?;
    if !status.success() {
        let log = std::fs::read_to_string(&forge_log).unwrap_or_default();
        anyhow::bail!("forge deploy failed:\n{log}");
    }

    let raw = std::fs::read_to_string(&deployment_path).context("read deployment.json")?;
    let json: Value = serde_json::from_str(&raw).context("parse deployment.json")?;
    let addr = |key: &str| -> anyhow::Result<Address> {
        json[key]
            .as_str()
            .with_context(|| format!("missing {key} in deployment"))?
            .parse()
            .with_context(|| format!("parse {key}"))
    };
    Ok(Deployment {
        bootstrap: addr("bootstrap")?,
        verifier: addr("verifier")?,
        ecdsa_asset: addr("ecdsaAsset")?,
        ed25519_asset: addr("ed25519Asset")?,
    })
}

async fn register_committee(provider: &Provider<Http>, d: &Deployment) -> anyhow::Result<()> {
    let verifier = AttestationVerifier::new(d.verifier, Arc::new(provider.clone()));
    for (i, &admin_key) in DEV_KEYS.iter().enumerate().take(COMMITTEE_SIZE) {
        let admin = wallet(admin_key, CHAIN_ID)?;
        let member_id = h256_from_u64(i as u64 + 1).to_fixed_bytes();
        let endpoint = format!("http://127.0.0.1:{}", BASE_PORT as usize + i);
        let bootstrap_pub = h256_from_u64(0xB000 + i as u64 + 1).to_fixed_bytes();
        let client_pub = h256_from_u64(0xC000 + i as u64 + 1).to_fixed_bytes();

        let digest = verifier
            .attestation_digest(
                d.bootstrap,
                member_id,
                admin.address(),
                endpoint.clone(),
                bootstrap_pub,
                client_pub,
            )
            .call()
            .await
            .context("attestationDigest")?;
        let attestation = attestation_bytes(&admin, digest)?;

        let bootstrap = Bootstrap::new(d.bootstrap, signer_client(provider, admin));
        bootstrap
            .register_member(member_id, endpoint, bootstrap_pub, client_pub, attestation)
            .send()
            .await
            .context("registerMember send")?
            .await
            .context("registerMember receipt")?;
    }

    let deployer = wallet(DEV_KEYS[0], CHAIN_ID)?;
    let bootstrap = Bootstrap::new(d.bootstrap, signer_client(provider, deployer));
    bootstrap.close_registration().send().await?.await?;
    bootstrap.complete_bootstrap().send().await?.await?;
    Ok(())
}

async fn set_allowed(
    provider: &Provider<Http>,
    asset: Address,
    spender: Address,
    enc: H256,
) -> anyhow::Result<()> {
    let deployer = wallet(DEV_KEYS[0], CHAIN_ID)?;
    let asset = MockAsset::new(asset, signer_client(provider, deployer));
    asset
        .set_allowed(spender, enc.to_fixed_bytes(), true)
        .send()
        .await
        .context("setAllowed send")?
        .await
        .context("setAllowed receipt")?;
    Ok(())
}

async fn derived_key(
    http: &reqwest::Client,
    base_url: &str,
    asset: Address,
    enc: H256,
) -> anyhow::Result<String> {
    let body = json!({
        "asset_contract": format!("{asset:?}").to_lowercase(),
        "encumbered_account": format!("{enc:?}"),
    });
    let (status, value) = post_json(http, &format!("{base_url}/v1/derived-key"), body).await?;
    anyhow::ensure!(status == 200, "derived-key failed: {value}");
    Ok(value["public_key"]
        .as_str()
        .context("public_key")?
        .to_string())
}

async fn post_sign(
    http: &reqwest::Client,
    spender: &ethers::signers::LocalWallet,
    asset: Address,
    enc: H256,
    message: &str,
) -> anyhow::Result<(reqwest::StatusCode, Value)> {
    // Sign requests go to the coordinator (node 0).
    let body = sign_request_body(spender, asset, enc, message)?;
    post_json(http, &format!("{}/v1/sign", node_url(0)), body).await
}

async fn get_json(http: &reqwest::Client, url: &str) -> anyhow::Result<Value> {
    let resp = http
        .get(url)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .with_context(|| format!("GET {url}"))?;
    anyhow::ensure!(resp.status().is_success(), "GET {url} -> {}", resp.status());
    resp.json().await.context("parse JSON response")
}
