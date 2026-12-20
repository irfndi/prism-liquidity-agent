/**
 * TX-history backfill barrel. Implementation lives in cohesive modules under
 * `engine/tx-history/`: shared types, DLMM instruction decoding/event folding,
 * sweep orchestration, JSON-RPC endpoint pool, and the production HTTP chain.
 */
export {
  shouldRunTxHistorySweep,
  TX_HISTORY_LAST_SIGNATURE_KEY,
  TX_HISTORY_LAST_TS_KEY,
  type RawInstruction,
  type RawWalletTransaction,
  type SerializedTokenDelta,
  type SignaturePage,
  type SignatureRef,
  type TxHistoryChain,
  type TxHistoryDb,
  type TxHistoryPoolInfo,
  type TxHistoryPositionEvent,
  type TxHistorySweepConfig,
  type TxHistorySweepDeps,
  type TxHistorySweepResult,
  type TxHistorySweepStatus,
} from "./tx-history/types.js";
export {
  anchorDiscriminator,
  applyTxHistoryEvents,
  computeWalletTokenDeltasFromBalances,
  decodeDlmmInstruction,
  dlmmProgramId,
  rawTransactionHasDlmmInstruction,
  type ClosedMissedPosition,
  type DecodedDlmmInstruction,
  type DlmmInstructionKind,
  type RawTokenBalanceEntry,
  type TxHistoryEvent,
  type TxHistoryStateResult,
} from "./tx-history/dlmm-decode.js";
export { isDlmmCandidate, isPermanentDecodeError, runTxHistorySweep } from "./tx-history/sweep.js";
export {
  resolveTxHistoryRpcUrls,
  TX_HISTORY_RPC_MAX_ATTEMPTS,
  type TxHistoryRpcSleep,
} from "./tx-history/rpc-pool.js";
export {
  createHttpTxHistoryChain,
  createRpcTokenDecimalsResolver,
  type HttpTxHistoryChainInput,
} from "./tx-history/http-chain.js";
