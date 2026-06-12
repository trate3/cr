// Settlement-environment selection for the measurement scripts.
//
// Execution gas for Ethereum L1, OP Stack, and Arbitrum is EVM-equivalent and
// measured on the default local EVM; their L1 data fees are captured separately
// from the mainnet oracles (capture-rollup-l1.ts). Only Sapphire diverges in
// execution gas (encrypted-at-rest storage + runtime gas schedule), so it is
// measured on its localnet with ordinary (non-confidential) transactions:
//
//   # Sapphire (ghcr.io/oasisprotocol/sapphire-localnet on :8545, see backend README):
//   COST_EVAL_BACKEND_ENV=sapphire npx hardhat run cost-eval/measure-evm.ts --network dev

/** Environment label that suffixes the results file and selects the report column. */
export const BACKEND_ENV = process.env.COST_EVAL_BACKEND_ENV ?? "local";
