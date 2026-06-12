# Running the infra-backed tests

`npm test` runs the full suite offline; tests that need extra services or
external infrastructure skip themselves there. Run those explicitly with the
commands below - each fixture provisions what it can and tears it down
afterward.

## Local (self-provisioning, one command)

Run from `backend_contracts/` unless noted.

| Test                 | Command                                | Needs                                      |
| -------------------- | -------------------------------------- | ------------------------------------------ |
| Committee e2e (Rust) | `make e2e` _(in `signing_committee/`)_ | anvil, forge, cargo                        |
| EVM via Kurtosis     | `npm run test:real-committee:kurtosis` | kurtosis, docker                           |
| Bitcoin regtest      | `npm run test:real-committee:bitcoin`  | docker                                     |
| Solana devnet        | `npm run test:solana-devnet`           | solana-test-validator                      |
| Solana + committee   | `npm run test:real-committee:solana`   | solana-test-validator, anvil, forge, cargo |

To run a path against a service you already have up, export its RPC env var
first (e.g. `SOLANA_RPC_URL=https://api.devnet.solana.com`) and the fixture uses
it instead of starting its own.

## Bitcoin public testnet (external infra)

The one path that needs real external infrastructure: it stands up a signing
committee on Ethereum **Hoodi** and drives a real **Bitcoin testnet4** deposit ->
withdrawal -> finalize round trip.

### Prerequisites

- A **Hoodi** RPC URL and a **funded** Hoodi deployer key.
- A synced **Bitcoin testnet4** node RPC (default port `48332`) with a loaded,
  spendable wallet.
- `npm ci` done in `backend_contracts/`; `forge`/`cast` and `cargo` on `PATH`
  (the committee binary is built automatically).

### 1. Configure secrets

Create `backend_contracts/.env.public-testnet` (gitignored via `.env.*`) from
the template below, then fill in the three empty values:

```sh
export HOODI_RPC_URL=
export HOODI_PRIVATE_KEY=
# Format: http://<user>:<password>@<host>:48332
export BITCOIN_RPC_URL=
export CROSSROADS_ENV_FILE=$PWD/.env.public-testnet
export PUBLIC_TESTNET_DEPLOYMENT_PATH=$PWD/tmp/public-testnet-deployment.json
# Uncomment only if your testnet4 node uses a named wallet:
# export BITCOIN_WALLET_NAME=
# Optional overrides:
# Committee size, odd and >= 3 (default 3):
# export SIGNING_COMMITTEE_SIZE=3
# Member keys, comma-separated; generated into CROSSROADS_ENV_FILE if unset:
# export COMMITTEE_MEMBER_PRIVATE_KEYS=
```

The npm scripts do **not** read this file, so source it in the shell you run
from:

```sh
cd backend_contracts
set -a; source .env.public-testnet; set +a
```

### 2. Fund two accounts

Only two - the committee members are funded automatically from the deployer.

- **Hoodi deployer** - `cast wallet address --private-key "$HOODI_PRIVATE_KEY"`;
  fund it with ~**1 Hoodi ETH** (covers the stack deploy plus 0.05 ETH to each of
  the 3 members).
- **Bitcoin testnet4 wallet** - fund it with >= **~0.002 tBTC** (the deposit is
  100,000 sats plus fees).

### 3. Deploy the asset stack to Hoodi

```sh
npm run test:public-testnets:deploy      # deploys to Hoodi, writes $PUBLIC_TESTNET_DEPLOYMENT_PATH
```

Reuse it on later runs by skipping this step while the deployment artifact and
on-chain contracts still exist.

### 4. Run the committee + Bitcoin round trip

```sh
npm run test:real-committee:bitcoin-public
```

This builds and starts the committee, generates/funds/registers the members,
runs the DKG, then broadcasts a real testnet4 deposit, waits for it to confirm,
processes it on Hoodi, has the committee sign and broadcast the withdrawal,
waits for that confirmation, and finalizes on Hoodi.

> testnet4 confirmations are real (~10-minute blocks), so a full run is
> typically **20-60 minutes**. The test prints the deposit/withdrawal txids so
> you can watch them on `https://mempool.space/testnet4`.
