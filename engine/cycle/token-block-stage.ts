/**
 * Token-level breaker read stage over an explicit narrow interface (#889).
 * Behaviour matches the former startup-and-hydration closure.
 */
import * as Effect from "effect/Effect";
import { tokenBlockRowBlocksEnter } from "../execution-helpers.js";
import type { AppConfig } from "../config-service.js";
import type { DbApi } from "../services.js";

export interface TokenBlockState {
  readonly db: Pick<DbApi, "getMetadata" | "getMetadataMany">;
  readonly config: Pick<AppConfig, "stablecoinMints">;
}

// Token-level breaker: a genuine live EXIT failure arms `token_block:<mint>`
// and a catastrophic realized loss (rug/drain) arms `token_rug_block:<mint>`.
// Every ENTER gate checks both legs against active blocks, so a broken exit
// route or a drained token blocks new deployment into that TOKEN (any pool
// holding it), not just into the pool that failed/rugged. Both keys store an
// EXPIRY timestamp (now + window) so each block reason can carry its own
// window (failure = tokenFailureBlockMs, rug = rugTokenBlockMs). Reads fail
// open (null on error) — a broken read must never freeze entry; a set block
// fails closed. Base legs (SOL + allowlisted stablecoins) are skipped on
// READ as well as write: a stale/legacy token_block or token_rug_block row
// on USDC/USDT/PYUSD/SOL (e.g. written under STABLECOIN_MINTS="" before the
// operator restored defaults) must never freeze every pool holding it.
export function findBlockedToken(
  state: TokenBlockState,
  pool: { readonly tokenX: string; readonly tokenY: string },
): Effect.Effect<{ mint: string; kind: "execution-failure" | "rug" } | null, never> {
  return Effect.gen(function* () {
    const now = Date.now();
    // One point-read query serves both legs' block + rug keys (same keys,
    // same freshness); legacy mocks fall back to per-key reads.
    const keys = [
      `token_block:${pool.tokenX}`,
      `token_rug_block:${pool.tokenX}`,
      `token_block:${pool.tokenY}`,
      `token_rug_block:${pool.tokenY}`,
    ];
    const many = state.db.getMetadataMany;
    const batch =
      many === undefined
        ? null
        : yield* many.call(state.db, keys).pipe(Effect.catch(() => Effect.succeed(null)));
    for (const mint of [pool.tokenX, pool.tokenY]) {
      const failureRaw =
        batch !== null
          ? (batch.get(`token_block:${mint}`) ?? null)
          : yield* state.db
              .getMetadata(`token_block:${mint}`)
              .pipe(Effect.catch(() => Effect.succeed(null)));
      if (tokenBlockRowBlocksEnter(mint, failureRaw, now, state.config.stablecoinMints)) {
        return { mint, kind: "execution-failure" };
      }
      const rugRaw =
        batch !== null
          ? (batch.get(`token_rug_block:${mint}`) ?? null)
          : yield* state.db
              .getMetadata(`token_rug_block:${mint}`)
              .pipe(Effect.catch(() => Effect.succeed(null)));
      if (tokenBlockRowBlocksEnter(mint, rugRaw, now, state.config.stablecoinMints)) {
        return { mint, kind: "rug" };
      }
    }
    return null;
  });
}
