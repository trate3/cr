# Bridge cost evaluation

Measures the per-operation cost of the Crossroads bridge across all three target
chains (Ethereum, Bitcoin, Solana) and prices each operation in USD against
multiple backend settlement chains at once.

The harness separates two concerns:

- **Measurement** records the deterministic _resource units_ each operation
  consumes - EVM gas, Bitcoin vsize, Solana lamports. These are reproducible and
  run entirely on a local Hardhat EVM (no mainnet, no funds, no external infra).
- **Pricing** converts units to USD under live, chain-specific fee models. Fee
  rates come from each chain; native-token and asset USD quotes come from
  Chainlink (with an explicit fallback for tokens that have no feed, e.g. ROSE).

Resource units don't depend on price, so a fork/testnet/local measurement yields
the same units as mainnet - only the per-unit price (a market snapshot) varies.

## Layout

| File                              | Role                                                                         |
| --------------------------------- | ---------------------------------------------------------------------------- |
| `resources.ts`                    | Bitcoin vsize/weight parser, EVM calldata profile (deterministic)            |
| `pricing.ts`                      | Pure fee math + per-stack USD conversion + offline L2 estimates              |
| `config.ts`                       | Backend-chain profiles (incl. Oasis Sapphire), Chainlink feeds               |
| `fetchers.ts`                     | Live fee/USD resolution (OP `getL1Fee`, Arbitrum `NodeInterface`, Chainlink) |
| `harness.ts`                      | Records operations into a `results-<chain>.json`                             |
| `measure-{evm,bitcoin,solana}.ts` | Deploy the stack, run each op, capture units                                 |
| `snapshot-prices.ts`              | Build a live price snapshot for the reporter                                 |
| `report.ts`                       | Render the USD report (one column per backend chain)                         |
| `solana-tx.ts`                    | Self-contained Solana v0 message builders                                    |

## Running

### Quick start (one command)

```sh
npm run cost:all
```

Measures every target on the local EVM, adds **native** Sapphire gas if its
localnet is up (`:8545`), captures exact rollup (OP/Base/Arbitrum) L1 fees from the
mainnet oracles if those RPCs are set, and renders the report. Set `PRICES_FILE`
for live USD; otherwise the illustrative example snapshot is used. The report
caption shows the generation date, asset USD prices, and every gas/fee rate applied.

To include native Sapphire, start the localnet first (see step 2 / backend README):

```sh
docker run -p8545:8545 ghcr.io/oasisprotocol/sapphire-localnet -test-mnemonic
npm run cost:all
```

The individual steps below are equivalent and useful for debugging.

### 1. Measure (local, no infra)

```sh
npm run cost:measure:evm
npm run cost:measure:bitcoin
npm run cost:measure:solana
```

Each writes `cost-eval/results/results-<chain>.json`. Backend prove/finalize gas
is dominated by proof verification, whose depth tracks the source block's
transaction count, so the proofs are synthesized at a representative size:

- `COST_EVAL_EVM_BLOCK_TXS` (default 200) - transactions in the synthetic EVM block.
- `COST_EVAL_BTC_MERKLE_DEPTH` (default 12) - Bitcoin Merkle path depth (~4k-tx block).

### 2. Snapshot prices (live)

```sh
# Backend RPCs (any subset; chains without an RPC are skipped):
export BACKEND_ETHEREUM_RPC_URL=...   BACKEND_OPTIMISM_RPC_URL=...
export BACKEND_BASE_RPC_URL=...       BACKEND_ARBITRUM_RPC_URL=...
export BACKEND_SAPPHIRE_RPC_URL=...
# Chainlink feeds (ETH/BTC/SOL USD) live on Ethereum mainnet:
export ETH_MAINNET_RPC_URL=...
# Optional source-chain fee rates:
export BITCOIN_RPC_URL=...            SOLANA_RPC_URL=...

npm run cost:snapshot   # -> cost-eval/prices.json
```

`prices.example.json` is a checked-in illustrative snapshot for offline rendering.

### 3. Report

```sh
PRICES_FILE=cost-eval/prices.json npm run cost:report   # or prices.example.json
```

Writes and prints `cost-eval/results/report.md`: a backend-settlement table (a
column per backend chain) and a source-chain table with the bridge-vs-native
overhead, per target chain.

For a leaner view, `npm run cost:report:focused` (or `COST_EVAL_REPORT_MODE=focused`)
writes `report-focused.md`: an asset-chain table (native transfer vs Crossroads
deposit/withdrawal per chain) and just the three recurring backend ops - prove
deposit, burn into spending balance, prove withdrawal - dropping deploys and setup.
`cost:all` and `cost:report:baseline:focused` produce it too.

### Unit tests

```sh
npm run cost:test
```

### Reproducible baseline

`prices.eval.json` (the price snapshot a report was evaluated against) and
`eval-results/` (the measured gas for that run, including native Sapphire) are
committed so a dollar-cost report can be reproduced - and audited - without live
RPCs or the Sapphire localnet:

```sh
npm run cost:report:baseline   # -> eval-results/report.md
```

`cost:report` also defaults to `prices.eval.json` when present (falling back to
the illustrative example), so live USD is used once the baseline is committed.
Refresh the baseline by re-running `npm run cost:snapshot` (or editing the JSON)
and copying the latest `results/` into `eval-results/`.

## Per-backend fee models

| Chain          | Stack                   | Model                                                                                                                                                                                                                                                                     |
| -------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ethereum L1    | -                       | `gasUsed x gasPrice`                                                                                                                                                                                                                                                      |
| Optimism, Base | OP Stack                | `gasUsed x l2GasPrice` **+** L1 data fee. Exact via `GasPriceOracle.getL1Fee(signedTx)` captured read-only at mainnet by `cost:capture:rollup-l1` (no funding); preferred over the offline Ecotone estimate, which ignores Fjord FastLZ compression and overshoots ~3-4x. |
| Arbitrum One   | Nitro                   | EVM-equivalent execution gas (local) **+** L1 component from `NodeInterface.gasEstimateL1Component`, captured read-only at **mainnet** by `cost:capture:rollup-l1`. Measuring on Arbitrum Sepolia is wrong - it reflects Sepolia L1, not mainnet (overstated ~6x).        |
| Oasis Sapphire | ParaTime (confidential) | `gasUsed x gasPrice` with a ~100 Gwei ROSE floor; **no** L1 data fee. Calldata is encrypted, so faithful gas needs a Sapphire-native measurement; no canonical Chainlink ROSE/USD feed (fallback quote, flagged in the report).                                           |

## Scope notes

- Committee MPC signing is off-chain compute (no chain fee); benchmark its
  latency separately (`signing_committee/scripts/bench_sign_latency.sh`).
- One-time setup (contract deploys, durable-nonce rent) is reported separately
  from per-transfer costs, not amortized.
- The Solana durable-nonce account rent is locked, recoverable capital, not a fee.
