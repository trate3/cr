# Crossroads bridge cost report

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

## ethereum

### Backend settlement cost (total USD)

| Operation | Gas (local) | Ethereum L1 | Optimism | Base | Arbitrum One | Oasis Sapphire |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Deploy block-hash oracle | 242921 | $0.1050 | $0.000435 | $0.002395 | $0.008119 | $0.000152 |
| Deploy MPT proof verifier | 1367168 | $0.5907 | $0.002440 | $0.0135 | $0.0455 | $0.000853 |
| Deploy transaction serializer | 824172 | $0.3561 | $0.001475 | $0.008126 | $0.0275 | $0.000514 |
| Deploy EVM bridge oracle | 1588206 | $0.6862 | $0.002834 | $0.0157 | $0.0529 | $0.000990 |
| Deploy asset contract | 2525277 | $1.09 | $0.004499 | $0.0249 | $0.0841 | $0.001575 |
| Register encumbered account | 47455 | $0.0205 | $0.000083 | $0.000467 | $0.001589 | $0.000030 |
| Prove + mint on backend | 328229 | $0.1418 | $0.000573 | $0.003227 | $0.0109 | $0.000205 |
| Lock spending balance (burn) | 112687 | $0.0487 | $0.000189 | $0.001103 | $0.003739 | $0.000071 |
| Prove withdrawal on backend | 326539 | $0.1411 | $0.000572 | $0.003211 | $0.0109 | $0.000204 |

### ...of which L1 data fee (rollups only)

| Operation | Optimism | Base | Arbitrum One |
| --- | ---: | ---: | ---: |
| Deploy block-hash oracle | $0.000040 | $0.000028 | $0.000132 |
| Deploy MPT proof verifier | $0.000218 | $0.000149 | $0.000568 |
| Deploy transaction serializer | $0.000136 | $0.000093 | $0.000363 |
| Deploy EVM bridge oracle | $0.000253 | $0.000173 | $0.000663 |
| Deploy asset contract | $0.000395 | $0.000271 | $0.001042 |
| Register encumbered account | $0.000006 | $0.000004 | $0.000029 |
| Prove + mint on backend | $0.000040 | $0.000027 | $0.000143 |
| Lock spending balance (burn) | $0.000006 | $0.000004 | $0.000034 |
| Prove withdrawal on backend | $0.000041 | $0.000028 | $0.000148 |

### Source-chain (ethereum) cost

| Operation | Units | USD |
| --- | ---: | ---: |
| Ethereum deposit tx (plain transfer) | 21000 gas | $0.009073 |
| Ethereum withdrawal tx (committee-signed) | 21320 gas | $0.009211 |
| Plain ETH transfer (no bridge binding) | 21000 gas | $0.009073 |
| -> Ethereum deposit tx (plain transfer) overhead vs native | | $0 |
| -> Ethereum withdrawal tx (committee-signed) overhead vs native | | $0.000138 |

## bitcoin

### Backend settlement cost (total USD)

| Operation | Gas (local) | Ethereum L1 | Optimism | Base | Arbitrum One | Oasis Sapphire |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Deploy block-hash oracle | 128625 | $0.0556 | $0.000230 | $0.001268 | $0.004310 | $0.000081 |
| Deploy Bitcoin bridge oracle | 3029092 | $1.31 | $0.005352 | $0.0298 | $0.1007 | $0.001888 |
| Deploy asset contract | 2525265 | $1.09 | $0.004499 | $0.0249 | $0.0841 | $0.001575 |
| Register encumbered account | 47455 | $0.0205 | $0.000083 | $0.000467 | $0.001589 | $0.000030 |
| Prove + mint on backend | 362080 | $0.1564 | $0.000625 | $0.003554 | $0.0120 | $0.000226 |
| Lock spending balance (burn) | 112651 | $0.0487 | $0.000189 | $0.001102 | $0.003738 | $0.000071 |
| Prove withdrawal on backend | 366721 | $0.1584 | $0.000635 | $0.003601 | $0.0122 | $0.000229 |

### ...of which L1 data fee (rollups only)

| Operation | Optimism | Base | Arbitrum One |
| --- | ---: | ---: | ---: |
| Deploy block-hash oracle | $0.000021 | $0.000015 | $0.000081 |
| Deploy Bitcoin bridge oracle | $0.000430 | $0.000295 | $0.001116 |
| Deploy asset contract | $0.000395 | $0.000271 | $0.001042 |
| Register encumbered account | $0.000006 | $0.000004 | $0.000029 |
| Prove + mint on backend | $0.000037 | $0.000025 | $0.000136 |
| Lock spending balance (burn) | $0.000006 | $0.000004 | $0.000034 |
| Prove withdrawal on backend | $0.000039 | $0.000027 | $0.000142 |

### Source-chain (bitcoin) cost

| Operation | Units | USD |
| --- | ---: | ---: |
| Bitcoin deposit tx (OP_RETURN + change) | 172 vB | $0.4236 |
| Bitcoin withdrawal tx (committee-signed) | 172 vB | $0.4236 |
| Plain P2WPKH transfer (no bridge binding) | 141 vB | $0.3473 |
| -> Bitcoin deposit tx (OP_RETURN + change) overhead vs native | | $0.0764 |
| -> Bitcoin withdrawal tx (committee-signed) overhead vs native | | $0.0764 |

## solana

### Backend settlement cost (total USD)

| Operation | Gas (local) | Ethereum L1 | Optimism | Base | Arbitrum One | Oasis Sapphire |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Deploy Solana transaction library | 2891073 | $1.25 | $0.005091 | $0.0284 | $0.0961 | $0.001802 |
| Deploy Solana bridge oracle | 2279289 | $0.9848 | $0.004062 | $0.0225 | $0.0759 | $0.001421 |
| Deploy asset contract | 2525265 | $1.09 | $0.004499 | $0.0249 | $0.0841 | $0.001575 |
| Configure durable nonce | 71328 | $0.0308 | $0.000122 | $0.000700 | $0.002384 | $0.000045 |
| Register encumbered account | 47599 | $0.0206 | $0.000084 | $0.000468 | $0.001594 | $0.000030 |
| Report finalized tx to oracle | 65739 | $0.0284 | $0.000122 | $0.000651 | $0.002230 | $0.000042 |
| Prove + mint on backend | 169728 | $0.0733 | $0.000289 | $0.001663 | $0.005644 | $0.000106 |
| Lock spending balance (burn) | 112795 | $0.0487 | $0.000190 | $0.001104 | $0.003743 | $0.000071 |
| Report finalized tx to oracle | 68309 | $0.0284 | $0.000122 | $0.000651 | $0.002230 | $0.000042 |
| Prove withdrawal on backend | 175383 | $0.0758 | $0.000301 | $0.001720 | $0.005836 | $0.000110 |

### ...of which L1 data fee (rollups only)

| Operation | Optimism | Base | Arbitrum One |
| --- | ---: | ---: | ---: |
| Deploy Solana transaction library | $0.000393 | $0.000269 | $0.001026 |
| Deploy Solana bridge oracle | $0.000358 | $0.000246 | $0.000948 |
| Deploy asset contract | $0.000395 | $0.000271 | $0.001040 |
| Configure durable nonce | $0.000006 | $0.000004 | $0.000039 |
| Register encumbered account | $0.000006 | $0.000004 | $0.000029 |
| Report finalized tx to oracle | $0.000015 | $0.000010 | $0.000068 |
| Prove + mint on backend | $0.000013 | $0.000009 | $0.000063 |
| Lock spending balance (burn) | $0.000006 | $0.000004 | $0.000034 |
| Report finalized tx to oracle | $0.000015 | $0.000010 | $0.000068 |
| Prove withdrawal on backend | $0.000016 | $0.000011 | $0.000070 |

### Source-chain (solana) cost

| Operation | Units | USD |
| --- | ---: | ---: |
| Durable nonce account rent (one-time, recoverable) | 1447680 lamports (rent) | $0.0927 |
| Solana deposit tx (transfer + memo) | 1 sig | $0.000320 |
| Solana withdrawal tx (advance nonce + transfer + memo) | 1 sig | $0.000320 |
| Plain SOL transfer (no bridge binding) | 1 sig | $0.000320 |
| -> Solana deposit tx (transfer + memo) overhead vs native | | $0 |
| -> Solana withdrawal tx (advance nonce + transfer + memo) overhead vs native | | $0 |
