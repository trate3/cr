# Crossroads bridge cost report (focused)

Generated 2026-06-10 - snapshot: **eval baseline (Chainlink USD; gas + OP L1 params from public RPCs)** - prices captured 2026-06-10
> Prices from cost-eval/prices.eval.json.
> Non-Chainlink USD quote used for: ROSE.
> Rollup L1 data fees are exact, captured read-only at mainnet L1 conditions (OP getL1Fee, Arbitrum NodeInterface); execution gas is the EVM-equivalent local measurement.


### Price inputs

**Asset prices (USD):** ETH $1,624.48 - BTC $61,575.66 - SOL $64.032 - ROSE $0.00620333 (non-Chainlink)

**Backend gas prices:**

| Chain | Gas price | L1 base fee | Blob base fee |
| --- | ---: | ---: | ---: |
| Ethereum L1 | 0.27 gwei | - | - |
| Optimism | 0.0010 gwei | 0.28 gwei | 0.016 gwei |
| Base | 0.0060 gwei | 0.28 gwei | 0.016 gwei |
| Arbitrum One | 0.020 gwei | - | - |
| Oasis Sapphire | 100.00 gwei | - | - |

**Source-chain fee rates:** Ethereum 0.27 gwei - Bitcoin 4 sat/vB - Solana 0 ulamports/CU priority

## Asset-chain transaction cost (native vs Crossroads)

| Asset chain | Native transfer | Crossroads deposit | Crossroads withdrawal |
| --- | ---: | ---: | ---: |
| Ethereum | $0.009073 (21000 gas) | $0.009073 (21000 gas) | $0.009211 (21320 gas) |
| Bitcoin | $0.3473 (141 vB) | $0.4236 (172 vB) | $0.4236 (172 vB) |
| Solana | $0.000320 (1 sig) | $0.000320 (1 sig) | $0.000320 (1 sig) |

## Backend settlement cost per operation (USD)

### Ethereum bridge - backend cost per operation (USD)

| Operation | Ethereum L1 | Optimism | Base | Arbitrum One | Oasis Sapphire |
| --- | ---: | ---: | ---: | ---: | ---: |
| Prove deposit (mint) | $0.1418 | $0.000573 | $0.003227 | $0.0109 | $0.000205 |
| Burn into spending balance | $0.0487 | $0.000189 | $0.001103 | $0.003739 | $0.000071 |
| Prove withdrawal (finalize) | $0.1411 | $0.000572 | $0.003211 | $0.0109 | $0.000204 |

### Bitcoin bridge - backend cost per operation (USD)

| Operation | Ethereum L1 | Optimism | Base | Arbitrum One | Oasis Sapphire |
| --- | ---: | ---: | ---: | ---: | ---: |
| Prove deposit (mint) | $0.1564 | $0.000625 | $0.003554 | $0.0120 | $0.000226 |
| Burn into spending balance | $0.0487 | $0.000189 | $0.001102 | $0.003738 | $0.000071 |
| Prove withdrawal (finalize) | $0.1584 | $0.000635 | $0.003601 | $0.0122 | $0.000229 |

### Solana bridge - backend cost per operation (USD)

| Operation | Ethereum L1 | Optimism | Base | Arbitrum One | Oasis Sapphire |
| --- | ---: | ---: | ---: | ---: | ---: |
| Prove deposit (mint) | $0.0733 | $0.000289 | $0.001663 | $0.005644 | $0.000106 |
| Burn into spending balance | $0.0487 | $0.000190 | $0.001104 | $0.003743 | $0.000071 |
| Prove withdrawal (finalize) | $0.0758 | $0.000301 | $0.001720 | $0.005836 | $0.000110 |
