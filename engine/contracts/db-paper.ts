import type { Effect } from "effect";
import type { OrcaPaperPositionRecord, RaydiumPaperPositionRecord } from "../types.js";

/** Isolated paper-only venue position ledgers (Raydium CLMM + Orca Whirlpool). */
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
}
