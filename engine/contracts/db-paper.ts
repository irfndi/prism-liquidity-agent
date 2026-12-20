import type { Effect } from "effect";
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

  /** All paper-only Raydium positions (open + closed), newest opened first. */
  readonly getRaydiumPaperPositions: () => Effect.Effect<
    ReadonlyArray<RaydiumPaperPositionRecord>,
    Error
  >;

  /** Upsert one paper-only Orca Whirlpool position row (isolated ledger). */
  readonly saveOrcaPaperPosition: (position: OrcaPaperPositionRecord) => Effect.Effect<void, Error>;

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
   * Upsert one DLMM Pro paper row only while the persisted book generation
   * still equals `expectedGeneration` (false when a reset intervened).
   */
  readonly saveDlmmProPaperPositionIfGeneration: (
    position: DlmmProPaperPositionRecord,
    expectedGeneration: number,
  ) => Effect.Effect<boolean, Error>;

  /** Persisted reset generation of the DLMM Pro paper book. */
  readonly getDlmmProPaperGeneration: () => Effect.Effect<number, Error>;

  /** All paper-only DLMM Pro positions (open + closed), newest opened first. */
  readonly getDlmmProPaperPositions: () => Effect.Effect<
    ReadonlyArray<DlmmProPaperPositionRecord>,
    Error
  >;
}
