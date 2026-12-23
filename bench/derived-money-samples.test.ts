/**
 * AX-DERIVE measurement seam: the SOL-reserve derivation reads the measured cost
 * of transactions the engine actually submitted. The bug this pins is a silent
 * one — an unwired reader leaves every sample empty, so the derivation always
 * falls back to its static floor and looks like it is working (the values are
 * valid, they are just never measured).
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { makePosition } from "./helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "prism-derived-money-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const ENTER_METADATA = JSON.stringify({
  txSignature: "enter-sig",
  prepReceipts: [
    { inputMint: "usdc", outputMint: "sol", txSignature: "prep-a", feeUsd: 0.004 },
    { inputMint: "sol", outputMint: "token", txSignature: "prep-b", feeUsd: 0.006 },
    // A receipt whose fee never resolved contributes nothing.
    { inputMint: "usdc", outputMint: "sol", txSignature: "prep-c", feeUsd: null },
  ],
});

describe("getMeasuredSolCostSamples — the reserve derivation has a live source", () => {
  it("returns the measured entry overheads and the per-transaction prep fees, ignoring unmeasured rows", async () => {
    const layer = DbLive(join(dir, "measured.db"));
    const samples = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolMeasuredA",
            positionId: "measured-a",
            positionPubKey: "measured-a",
            entryOverheadUsd: 1.25,
            timestamp: 1_000,
          }),
        );
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolMeasuredB",
            positionId: "measured-b",
            positionPubKey: "measured-b",
            entryOverheadUsd: null,
            timestamp: 2_000,
          }),
        );
        yield* db.savePositionEvent({
          id: "event-enter-1",
          poolAddress: "PoolMeasuredA",
          positionPubKey: "measured-a",
          positionId: "measured-a",
          event: "ENTER",
          valueUsd: null,
          feesUsd: null,
          price: null,
          metadata: ENTER_METADATA,
          createdAt: 1_000,
        });
        yield* db.savePositionEvent({
          id: "event-enter-2",
          poolAddress: "PoolMeasuredB",
          positionPubKey: "measured-b",
          positionId: "measured-b",
          event: "ENTER",
          valueUsd: null,
          feesUsd: null,
          price: null,
          metadata: "not json at all",
          createdAt: 2_000,
        });
        const read = db.getMeasuredSolCostSamples;
        if (read === undefined) throw new Error("reader missing");
        return yield* read.call(db, 25);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
    expect(samples.entryOverheadsUsd).toEqual([1.25]);
    expect(samples.prepTxFeesUsd).toEqual([0.004, 0.006]);
  });
});
