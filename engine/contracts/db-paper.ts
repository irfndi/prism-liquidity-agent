import type * as Effect from "effect/Effect";
import type {
  DlmmProPaperPositionRecord,
  OrcaPaperPositionRecord,
  RaydiumPaperPositionRecord,
} from "../types.js";

/** Isolated paper-only venue position ledgers (Raydium CLMM, Orca Whirlpool, DLMM Pro). */
export interface DbPaperApi {
  /** Upsert one paper-only Raydium CLMM position row (isolated ledger). */
  readonly saveRaydiumPaperPosition: (
    position: RaydiumPaperPositionRecord,
  ) => Effect.Effect<void, Error>;

  /**
   * Upsert one paper-only Raydium CLMM row only when the persisted reset
   * generation still equals `expectedGeneration` (checked inside the write
   * transaction). False means a reset intervened and the caller must abort.
   */
  readonly saveRaydiumPaperPositionIfResetGeneration: (
    position: RaydiumPaperPositionRecord,
    expectedGeneration: number,
  ) => Effect.Effect<boolean, Error>;

  /** Current persisted Raydium paper reset generation (0 when unset). */
  readonly getRaydiumPaperResetGeneration: () => Effect.Effect<number, Error>;

  /** All paper-only Raydium positions (open + closed), newest opened first. */
  readonly getRaydiumPaperPositions: () => Effect.Effect<
    ReadonlyArray<RaydiumPaperPositionRecord>,
    Error
  >;

  /** Upsert one paper-only Orca Whirlpool position row (isolated ledger). */
  readonly saveOrcaPaperPosition: (position: OrcaPaperPositionRecord) => Effect.Effect<void, Error>;

  /**
   * Upsert one paper-only Orca Whirlpool row only when the persisted reset
   * generation still equals `expectedGeneration` (checked inside the write
   * transaction). False means a reset intervened and the caller must abort.
   */
  readonly saveOrcaPaperPositionIfResetGeneration: (
    position: OrcaPaperPositionRecord,
    expectedGeneration: number,
  ) => Effect.Effect<boolean, Error>;

  /** Current persisted Orca paper reset generation (0 when unset). */
  readonly getOrcaPaperResetGeneration: () => Effect.Effect<number, Error>;

  /** All paper-only Orca positions (open + closed), newest opened first. */
  readonly getOrcaPaperPositions: () => Effect.Effect<
    ReadonlyArray<OrcaPaperPositionRecord>,
    Error
  >;

  /** Upsert one paper-only Meteora DLMM Pro position row (isolated ledger). */
  readonly saveDlmmProPaperPosition: (
    position: DlmmProPaperPositionRecord,
  ) => Effect.Effect<void, Error>;

  /**
   * Conditional DLMM Pro paper upsert: writes only when the persisted reset
   * generation still equals `expectedGeneration` inside the write transaction;
   * false means a reset intervened and the caller must abort its stale batch.
   */
  readonly saveDlmmProPaperPositionIfResetGeneration: (
    position: DlmmProPaperPositionRecord,
    expectedGeneration: number,
  ) => Effect.Effect<boolean, Error>;

  /** Current persisted DLMM Pro paper reset generation (0 when unset). */
  readonly getDlmmProPaperResetGeneration: () => Effect.Effect<number, Error>;

  /** All paper-only DLMM Pro positions (open + closed), newest opened first. */
  readonly getDlmmProPaperPositions: () => Effect.Effect<
    ReadonlyArray<DlmmProPaperPositionRecord>,
    Error
  >;

  /**
   * Delete closed venue paper-book rows (`closed_at IS NOT NULL`) older than
   * `olderThanMs` across Raydium, Orca, and DLMM Pro in bounded chunks. Open
   * rows (`closed_at IS NULL`) are never pruned.
   */
  readonly pruneClosedPaperPositions: (olderThanMs: number) => Effect.Effect<number, Error>;
}
