import * as Effect from "effect/Effect";
import { SOL_MINT } from "./constants.js";
import type { PositionRecord } from "./db-service.js";
import { exitReasonTag } from "./exit-reason.js";
import { createLogger } from "./logger.js";
import { isRotationArmValid } from "./market-runner.js";
import { proposalConsumedMetadataKey } from "./proposal-consumed.js";
import type { DbApi, StrategyApi } from "./services.js";
import type { AgentDecision } from "./types.js";

/**
 * Shared execution helpers for the paper + live dispatch paths: DB persistence
 * wrappers, position lookup, rug blocks, rotation arms, and the result/range
 * contracts both executors return. Extracted from `program.ts` (Phase 1 pure
 * leaf extraction) so the scan-loop module stays below its size ratchet.
 */

const logger = createLogger("program");

/**
 * Run a DB persistence effect, logging (not swallowing) failures so a desync
 * between in-memory trackedPositions and SQLite is observable. Best-effort by
 * design — reconcilePositions and the on-chain record are the backstop — but
 * silent loss of a capital-state write is a reliability gap.
 */
export function persist<T>(
  label: string,
  effect: Effect.Effect<T, Error, never>,
): Effect.Effect<void, never, never> {
  return Effect.catch(effect, (err) =>
    Effect.sync(() =>
      logger.warn(
        `DB persistence failed for ${label}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    ),
  );
}

/**
 * Number predicate used at JSON/config boundaries. `Number.isFinite` rejects
 * strings and other JSON values without coercion.
 */
export function finiteNonNegativeNumber(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** Metadata writes from the executor paths: some test mocks omit
 * setMetadata, so guard before calling — a metadata write must never fail an
 * ENTER/EXIT. */
export const persistMetadataIfSupported = (
  db: DbApi,
  key: string,
  value: string,
): Effect.Effect<void, never> =>
  db.setMetadata != null
    ? db.setMetadata(key, value).pipe(Effect.catch(() => Effect.void))
    : Effect.void;

/** Record the consumed marker; false when the DB cannot store metadata. */
export function markProposalConsumed(
  db: Partial<Pick<DbApi, "setMetadata">>,
  proposalId: string,
): Effect.Effect<boolean, never> {
  const write = db.setMetadata;
  if (write === undefined) return Effect.succeed(false);
  return write(proposalConsumedMetadataKey(proposalId), String(Date.now())).pipe(
    Effect.map((): boolean => true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

/**
 * Consumed-marker state for one proposal. Three outcomes, never two: a failed
 * metadata read is UNKNOWN, not "not consumed". When the delete and the status
 * write both failed, this marker can be the ONLY evidence that an unresolved
 * ENTER was already applied — treating the failed read as permission to replay
 * would dispatch a second entry while the first may exist on-chain. Callers
 * skip the proposal for that cycle on `unknown` (fail closed).
 */
export type ProposalConsumedState = "consumed" | "not_consumed" | "unknown";

export function proposalConsumedState(
  db: Pick<DbApi, "getMetadata">,
  proposalId: string,
): Effect.Effect<ProposalConsumedState, never> {
  return db.getMetadata(proposalConsumedMetadataKey(proposalId)).pipe(
    Effect.map((raw): ProposalConsumedState =>
      raw !== null && raw.length > 0 ? "consumed" : "not_consumed",
    ),
    Effect.catch(() => Effect.succeed("unknown" as const)),
  );
}

/** All tracked positions on a pool — a pool may hold several (tight+wide pairs). */
export function positionsForPool(
  trackedPositions: Map<string, PositionRecord>,
  poolAddress: string,
): PositionRecord[] {
  const out: PositionRecord[] = [];
  for (const pos of trackedPositions.values()) {
    if (pos.poolAddress === poolAddress) out.push(pos);
  }
  return out;
}

/**
 * The position a decision acts on. Explicit positionId wins; an untargeted
 * decision resolves to the pool's position only when exactly one exists —
 * with several, ambiguity fails closed (undefined) rather than hitting the
 * wrong row.
 */
export function resolveTargetPosition(
  trackedPositions: Map<string, PositionRecord>,
  decision: AgentDecision,
): PositionRecord | undefined {
  if (decision.positionId !== undefined) {
    const position = trackedPositions.get(decision.positionId);
    return position?.poolAddress === decision.poolAddress ? position : undefined;
  }
  const poolPositions = positionsForPool(trackedPositions, decision.poolAddress);
  return poolPositions.length === 1 ? poolPositions[0] : undefined;
}

/**
 * Which token legs should be rug-blocked after a position closed at a
 * catastrophic realized loss. Returns only the NON-stable legs: a rug blocks
 * the rugged token, never the base (stablecoin/SOL) leg it was paired with, so
 * a drained token cannot lock USDC/SOL out of every other pool on the market.
 */
export function resolveRugBlockMints(input: {
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number;
  readonly rugExitLossPct: number;
  readonly stablecoinMints: ReadonlySet<string>;
  readonly tokenX: string | undefined;
  readonly tokenY: string | undefined;
}): ReadonlyArray<string> {
  const { realizedPnlUsd, depositedUsd, rugExitLossPct, stablecoinMints } = input;
  if (realizedPnlUsd === null || depositedUsd <= 0) return [];
  if (-realizedPnlUsd / depositedUsd < rugExitLossPct) return [];
  const isStable = (mint: string) => mint === SOL_MINT || stablecoinMints.has(mint);
  return [input.tokenX, input.tokenY].filter(
    (mint): mint is string => mint !== undefined && mint !== "" && !isStable(mint),
  );
}

/**
 * Which token legs should be execution-failure-blocked after a genuine live
 * EXIT failure. Like the rug path, base legs (native SOL + allowlisted
 * stablecoins) are never blocked: a failed swap on one pool must not freeze
 * SOL/USDC out of every other market pool for the block window.
 */
export function tokenFailureBlockMints(input: {
  readonly tokenX: string | undefined;
  readonly tokenY: string | undefined;
  readonly stablecoinMints: ReadonlySet<string>;
}): ReadonlyArray<string> {
  const isMajor = (mint: string) => mint === SOL_MINT || input.stablecoinMints.has(mint);
  return [input.tokenX, input.tokenY].filter(
    (mint): mint is string => mint !== undefined && mint !== "" && !isMajor(mint),
  );
}

export interface EntryExecutionBounds {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

export function resolveEntryRangeForExecution(
  strategy: StrategyApi,
  entryRangeBounds: EntryExecutionBounds | undefined,
  activeBinId: number,
  binStep: number,
  entryRangeHalfWidth: number | undefined,
  entryDipOffsetBins: number | undefined,
): EntryExecutionBounds {
  if (entryRangeBounds !== undefined) return entryRangeBounds;
  return strategy.recommendBinRange(activeBinId, binStep, entryRangeHalfWidth, entryDipOffsetBins);
}

export interface DecisionExecutionResult {
  executed: boolean;
  error: string | undefined;
  skipped?: boolean | undefined;
  /**
   * Wallet funds moved even though the decision skipped (e.g. an ENTER whose
   * prep swaps settled before a pre-signing rent abort). Defaults to
   * `!skipped`; the cycle must re-read the wallet whenever true.
   */
  fundsMoved?: boolean | undefined;
  pendingVerification?: boolean | undefined;
  positionIds?: readonly string[] | undefined;
  ladderPairId?: string | undefined;
}

/** G2 rotation-arm re-check: a Rotation EXIT executes only while its arm is
 * fresh and the runner still qualifies — cancel-and-preserve otherwise. */
function rotationArmIsValid(raw: string, deps: RotationArmDeps): boolean {
  return isRotationArmValid({
    raw,
    nowMs: Date.now(),
    armTtlMs: deps.rotationArmMs,
    poolAprByAddress: deps.poolAprByAddress,
    runnerMinFeeApr: deps.runnerMinFeeApr,
  });
}

function checkRotationArm(
  deps: RotationArmDeps,
  decision: AgentDecision,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const armRaw = yield* deps.db
      .getMetadata(`rotarm:${decision.poolAddress}`)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const armValid = armRaw !== null && rotationArmIsValid(armRaw, deps);
    yield* persistMetadataIfSupported(deps.db, `rotarm:${decision.poolAddress}`, "");
    if (!armValid) {
      logger.warn(
        `[rotation-canceled] EXIT skipped on ${decision.poolAddress} — runner no longer qualifies; incumbent preserved`,
      );
    }
    return armValid;
  });
}

/** Minimal rotation-arm dependency surface (shared by the paper + live EXIT paths). */
export interface RotationArmDeps {
  readonly db: DbApi;
  readonly rotationArmMs?: number | undefined;
  readonly poolAprByAddress?:
    | ReadonlyMap<
        string,
        { feeAprPct: number; tvlUsd?: number | undefined; measured?: boolean | undefined }
      >
    | undefined;
  readonly runnerMinFeeApr?: number | undefined;
}

/**
 * Record the entry-signal outcome when both the signal id and PnL are known.
 * Non-finite PnL (NaN/Infinity from an unpriceable close) is unknown too —
 * it must never become an evolution training label, live or paper.
 */
export function recordSignalOutcomeIfKnown(
  db: DbApi,
  entrySignalSnapshotId: number | null | undefined,
  realizedPnlUsd: number | null,
): Effect.Effect<void, never> {
  if (entrySignalSnapshotId == null || realizedPnlUsd == null || !Number.isFinite(realizedPnlUsd))
    return Effect.void;
  return db
    .recordSignalOutcome(entrySignalSnapshotId, realizedPnlUsd)
    .pipe(Effect.catch(() => Effect.void));
}

/** Rotation EXIT gate: true when the arm lapsed and the incumbent is preserved. */
export function isExitRotationBlocked(
  deps: RotationArmDeps,
  decision: AgentDecision,
): Effect.Effect<boolean, never> {
  if (exitReasonTag(decision.reasoning) !== "rotation") return Effect.succeed(false);
  return checkRotationArm(deps, decision).pipe(Effect.map((armValid) => !armValid));
}

/** Pure read-side token-block gate (`findBlockedToken` in token-block-stage.ts):
 *  a `token_block` / `token_rug_block` metadata row blocks ENTER iff its mint is
 *  NOT a base leg (SOL or an allowlisted stablecoin) and the row is present with
 *  an unexpired expiry timestamp (strict `nowMs < expiresMs`). Base legs are
 *  skipped on read as well as write so a stale/legacy row on USDC/USDT/PYUSD/SOL
 *  can never black out every pool paired with that base. Lean twin:
 *  `token_block_row_blocks_enter`. */
export function tokenBlockRowBlocksEnter(
  mint: string,
  blockRowRaw: string | null,
  nowMs: number,
  stablecoinMints: ReadonlySet<string>,
): boolean {
  if (mint === SOL_MINT || stablecoinMints.has(mint)) return false;
  return blockRowRaw !== null && nowMs < Number(blockRowRaw);
}

/** Rug-block inputs shared by the live and paper executors. Every field is
 *  required so neither executor can omit a knob and fall back to a private
 *  literal (e.g. hardcoding 7d when the operator set RUG_TOKEN_BLOCK_MS). */
interface ExitRugBlockInput {
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number;
  readonly rugExitLossPct: number;
  readonly rugTokenBlockMs: number;
  readonly stablecoinMints: ReadonlySet<string>;
  readonly tokenX: string | undefined;
  readonly tokenY: string | undefined;
}

/** Persist rug-token blocks after a catastrophic EXIT (live or paper).
 *  Single shared persistence path so live and paper arm identical mints and
 *  windows. Write failures warn and fail open — never block the close. */
export function persistExitRugBlocks(
  db: DbApi,
  poolAddress: string,
  input: ExitRugBlockInput,
): Effect.Effect<void, never> {
  const rugMints = resolveRugBlockMints(input);
  if (rugMints.length === 0) return Effect.void;
  return Effect.gen(function* () {
    const rugExpiresAt = Date.now() + input.rugTokenBlockMs;
    for (const mint of rugMints) {
      yield* db.setMetadata(`token_rug_block:${mint}`, String(rugExpiresAt)).pipe(
        Effect.catch((err) =>
          Effect.sync(() =>
            logger.warn("Failed to record rug-token block", {
              pool: poolAddress,
              mint,
              error: String(err),
            }),
          ),
        ),
      );
    }
  });
}
