/**
 * Recovery of unfinished live DLMM Pro entry intents.
 *
 * An entry intent is persisted BEFORE the open transaction is submitted, so a
 * crash/failure between the on-chain open and the position-record write is
 * reconciled here instead of leaving a funded position untracked. An unresolved
 * intent blocks further ENTERs (a funded position must never be invisible)
 * while EXIT/cleanup keep running.
 */
import * as Effect from "effect/Effect";
import type { DlmmProLiveAdapter, DlmmProLiveEntryIntent } from "./dlmm-pro-live.js";
import { createLogger } from "./logger.js";
import type { VenuePositionRef } from "./venue-model.js";

const logger = createLogger("dlmm-pro-live-cycle");

/**
 * Conservative wall-clock validity window for a submitted open transaction
 * (a Solana blockhash expires after ~150 slots — well under two minutes on
 * mainnet). An `absent` read inside this window is NOT proof that the
 * submitted transaction never landed, so the unfinished intent is kept (and
 * ENTER stays blocked) until the window expires.
 */
const DLMM_PRO_ENTRY_INTENT_VALIDITY_MS = 150_000;

type EntryIntentCleanup =
  /** Nothing is on-chain (or the cleanup close confirmed): drop the intent. */
  | { readonly kind: "cleared" }
  /**
   * The intent's open transaction was submitted inside its blockhash validity
   * window: an `absent` read is not yet proof of non-execution. Keep the intent
   * (and block ENTER) and retry until the window expires.
   */
  | { readonly kind: "awaiting-validity" }
  /** Present/unreadable/close-failed: keep the intent and block ENTER. */
  | { readonly kind: "unresolved" };

interface EntryIntentRecoveryStore {
  readonly list: () => Effect.Effect<ReadonlyArray<DlmmProLiveEntryIntent>, Error>;
  readonly remove: (positionAddress: string) => Effect.Effect<void, Error>;
}

export interface EntryIntentRecoveryDeps {
  readonly nowMs: number;
  readonly adapter: Pick<DlmmProLiveAdapter, "reconcilePosition" | "closePosition">;
  readonly entryIntents: EntryIntentRecoveryStore;
  readonly onWarning: (message: string, detail?: Readonly<Record<string, string>>) => void;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: promise rejections are unknown by construction.
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function attempt<T>(fn: () => Promise<T>): Effect.Effect<T, Error> {
  return Effect.tryPromise({ try: fn, catch: asError });
}

/** True while a submitted open transaction could still land on-chain. */
function submissionMayStillLand(intent: DlmmProLiveEntryIntent, nowMs: number): boolean {
  const submittedAtMs = intent.submittedAtMs;
  if (submittedAtMs === null || submittedAtMs === undefined) return false;
  if (!Number.isFinite(submittedAtMs)) return false;
  return nowMs < submittedAtMs + DLMM_PRO_ENTRY_INTENT_VALIDITY_MS;
}

/**
 * Close a partial entry left by a crash/failure between the on-chain open and
 * the position-record write. `absent` means nothing landed ONCE the intent's
 * submission window has passed; inside that window a submitted transaction can
 * still land, so the intent is kept. `unreadable` also keeps the intent (a
 * transport failure is not proof the position is gone).
 */
function cleanupEntryIntent(
  deps: EntryIntentRecoveryDeps,
  intent: DlmmProLiveEntryIntent,
): Effect.Effect<EntryIntentCleanup, never> {
  const reference: VenuePositionRef = {
    kind: "position-nft",
    venue: "meteora-dlmm-pro",
    poolAddress: intent.poolAddress,
    positionPubKey: intent.positionAddress,
    nftMint: intent.nftMint,
    nftTokenAccount: intent.nftAccount,
  };
  return Effect.gen(function* () {
    const reconcile = yield* attempt(() => deps.adapter.reconcilePosition(reference)).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (reconcile === null) return { kind: "unresolved" } as const;
    if (reconcile.status === "unreadable") return { kind: "unresolved" } as const;
    if (reconcile.status === "absent") {
      if (submissionMayStillLand(intent, deps.nowMs)) {
        return { kind: "awaiting-validity" } as const;
      }
      return { kind: "cleared" } as const;
    }
    const closed = yield* attempt(() =>
      deps.adapter.closePosition({
        reference,
        entryOverheadUsd: null,
        depositedUsd: 0,
        priorFeesUsd: 0,
        priorRewardsUsd: 0,
        closeCostsUsd: 0,
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          // Reconciliation must stay diagnosable: a zero-liquidity orphan can
          // permanently block ENTERs, and a silent null hid the 2026-12
          // `PoolError 6037` reason in live production.
          logger.warn("[dlmm-pro-live] failed to close orphaned entry intent position", {
            position: intent.positionAddress,
            pool: intent.poolAddress,
            error: asError(error).message,
          });
          return null;
        }),
      ),
    );
    return closed !== null ? ({ kind: "cleared" } as const) : ({ kind: "unresolved" } as const);
  });
}

/**
 * Reconcile every persisted pre-submit entry intent: clear intents whose
 * position record already exists, and close/clear the rest. An unresolved
 * intent blocks further ENTERs (a funded position must never be invisible)
 * while EXIT/cleanup keep running.
 */
export function recoverEntryIntents(
  deps: EntryIntentRecoveryDeps,
  knownPositionIds: ReadonlySet<string>,
  warnings: string[],
): Effect.Effect<string | null, never> {
  return Effect.gen(function* () {
    const intents = yield* deps.entryIntents.list().pipe(Effect.catch(() => Effect.succeed(null)));
    if (intents === null) {
      warnings.push("[entry-intent] persisted entry intents are unreadable — ENTER blocked");
      return "[entry-intent] persisted entry intents are unreadable";
    }
    let blocked: string | null = null;
    for (const intent of intents) {
      if (knownPositionIds.has(intent.positionAddress)) {
        yield* deps.entryIntents
          .remove(intent.positionAddress)
          .pipe(Effect.catch(() => Effect.void));
        continue;
      }
      const cleanup = yield* cleanupEntryIntent(deps, intent);
      if (cleanup.kind === "cleared") {
        yield* deps.entryIntents
          .remove(intent.positionAddress)
          .pipe(Effect.catch(() => Effect.void));
        warnings.push(`[entry-intent] recovered unfinished entry ${intent.positionAddress}`);
        continue;
      }
      if (cleanup.kind === "awaiting-validity") {
        // The open transaction was submitted and its blockhash can still land:
        // clearing on an immediate `absent` read could orphan the position and
        // its rent once it executes.
        blocked =
          `[entry-intent] unfinished entry ${intent.positionAddress} on pool ${intent.poolAddress} ` +
          `was submitted inside its blockhash validity window — awaiting non-execution, ENTER blocked`;
        warnings.push(blocked);
        deps.onWarning("DLMM Pro entry intent awaits submitted-tx validity; ENTER blocked", {
          position: intent.positionAddress,
          pool: intent.poolAddress,
        });
        continue;
      }
      blocked = `[entry-intent] unfinished entry ${intent.positionAddress} on pool ${intent.poolAddress} is not reconcilable — ENTER blocked`;
      warnings.push(blocked);
      deps.onWarning("DLMM Pro entry intent could not be reconciled; ENTER blocked", {
        position: intent.positionAddress,
        pool: intent.poolAddress,
      });
    }
    return blocked;
  });
}
