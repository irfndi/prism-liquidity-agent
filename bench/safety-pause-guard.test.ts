import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { asOwner } from "./helpers.js";
import type { SafetyPauseRecord } from "../engine/types.js";

const base = {
  walletAddress: "WalletPause111111111111111111111111111111111",
  agentInstanceId: "primary",
  reason: "daily_drawdown" as const,
};

describe("safety pause conditional upsert", () => {
  it("a stale unresolved arm cannot reopen a resolved pause", async () => {
    const paused = await Effect.runPromise(
      asOwner<Effect.Effect<SafetyPauseRecord | null, Error, never>>(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.saveSafetyPause({ ...base, triggeredAt: 1_000, resolvedAt: null });
          yield* db.saveSafetyPause({ ...base, triggeredAt: 1_000, resolvedAt: 2_000 });
          yield* db.saveSafetyPause({ ...base, triggeredAt: 1_000, resolvedAt: null });
          return yield* db.getSafetyPause(base.walletAddress, base.agentInstanceId);
        }).pipe(Effect.provide(DbLive(":memory:"))),
      ),
    );
    expect(paused?.resolvedAt).toBe(2_000);
  });

  it("a newer arm can re-arm after resolution and a resolution lands once", async () => {
    const out = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly rearmed: SafetyPauseRecord | null;
            readonly resolved: SafetyPauseRecord | null;
          },
          Error,
          never
        >
      >(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.saveSafetyPause({ ...base, triggeredAt: 1_000, resolvedAt: null });
          yield* db.saveSafetyPause({ ...base, triggeredAt: 1_000, resolvedAt: 2_000 });
          yield* db.saveSafetyPause({ ...base, triggeredAt: 3_000, resolvedAt: null });
          const rearmed = yield* db.getSafetyPause(base.walletAddress, base.agentInstanceId);
          yield* db.saveSafetyPause({ ...base, triggeredAt: 3_000, resolvedAt: 4_000 });
          yield* db.saveSafetyPause({ ...base, triggeredAt: 3_000, resolvedAt: 4_500 });
          const resolved = yield* db.getSafetyPause(base.walletAddress, base.agentInstanceId);
          return { rearmed, resolved };
        }).pipe(Effect.provide(DbLive(":memory:"))),
      ),
    );
    expect(out.rearmed?.resolvedAt).toBeNull();
    expect(out.rearmed?.triggeredAt).toBe(3_000);
    expect(out.resolved?.resolvedAt).toBe(4_000);
  });
});
