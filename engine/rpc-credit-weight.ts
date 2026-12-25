/**
 * Observation-only RPC credit-weight estimates (#609).
 *
 * HTTP request counts and wire bytes do not model what RPC providers bill: a
 * standard Solana JSON-RPC call costs 1 credit, a `getProgramAccounts` scan
 * costs 10 credits, and a JSON-RPC batch is one HTTP request that still bills
 * every logical item. This table gives the wire meter a deterministic credit
 * estimate per logical call.
 *
 * Weights follow published provider schedules (Solana JSON-RPC + Helius DAS):
 * - standard Solana JSON-RPC methods: 1 credit
 * - `getProgramAccounts`: 10 credits
 * - `getProgramAccountsV2`: 1 credit per page (each call is one page)
 * - Helius DAS methods: 10 credits
 * - unknown or custom methods: 1 credit (fallback)
 *
 * Strictly observational: credit weights never gate, slow, or shed traffic,
 * and never convert a dispatch budget into credit enforcement.
 */

const DEFAULT_RPC_CREDIT_WEIGHT = 1;
const PROGRAM_ACCOUNTS_CREDIT_WEIGHT = 10;
const PROGRAM_ACCOUNTS_V2_CREDIT_WEIGHT = 1;
const DAS_CREDIT_WEIGHT = 10;

/** Standard Solana JSON-RPC methods billed at 1 credit per logical call. */
const STANDARD_SOLANA_RPC_METHODS: ReadonlyArray<string> = [
  "getAccountInfo",
  "getBalance",
  "getBlock",
  "getBlockCommitment",
  "getBlockHeight",
  "getBlockProduction",
  "getBlockTime",
  "getBlocks",
  "getBlocksWithLimit",
  "getClusterNodes",
  "getEpochInfo",
  "getEpochSchedule",
  "getFeeForMessage",
  "getFirstAvailableBlock",
  "getGenesisHash",
  "getHealth",
  "getHighestSnapshotSlot",
  "getIdentity",
  "getInflationGovernor",
  "getInflationRate",
  "getInflationReward",
  "getLargestAccounts",
  "getLatestBlockhash",
  "getLeaderSchedule",
  "getMaxRetransmitSlot",
  "getMaxShredInsertSlot",
  "getMinimumBalanceForRentExemption",
  "getMultipleAccounts",
  "getRecentPerformanceSamples",
  "getRecentPrioritizationFees",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getSlot",
  "getSlotLeader",
  "getSlotLeaders",
  "getStakeActivation",
  "getSupply",
  "getTokenAccountBalance",
  "getTokenAccountsByDelegate",
  "getTokenAccountsByOwner",
  "getTokenLargestAccounts",
  "getTokenSupply",
  "getTransaction",
  "getTransactionCount",
  "getVersion",
  "getVoteAccounts",
  "isBlockhashValid",
  "minimumLedgerSlot",
  "requestAirdrop",
  "sendTransaction",
  "simulateTransaction",
];

/** Helius Digital Asset Standard (DAS) methods billed at 10 credits. */
const HELIUS_DAS_METHODS: ReadonlyArray<string> = [
  "getAsset",
  "getAssetBatch",
  "getAssetsByOwner",
  "getAssetsByGroup",
  "getAssetsByCreator",
  "getAssetsByAuthority",
  "searchAssets",
  "getAssetProof",
  "getAssetProofBatch",
  "getTokenAccounts",
];

const RPC_CREDIT_WEIGHTS: ReadonlyMap<string, number> = new Map([
  ...STANDARD_SOLANA_RPC_METHODS.map((method) => [method, DEFAULT_RPC_CREDIT_WEIGHT] as const),
  ["getProgramAccounts", PROGRAM_ACCOUNTS_CREDIT_WEIGHT] as const,
  ["getProgramAccountsV2", PROGRAM_ACCOUNTS_V2_CREDIT_WEIGHT] as const,
  ...HELIUS_DAS_METHODS.map((method) => [method, DAS_CREDIT_WEIGHT] as const),
]);

/**
 * Estimated provider credits for ONE logical JSON-RPC call. Method names are
 * matched after trimming; anything not in the table falls back to 1 credit.
 */
export function rpcCreditWeight(method: string): number {
  return RPC_CREDIT_WEIGHTS.get(method.trim()) ?? DEFAULT_RPC_CREDIT_WEIGHT;
}
