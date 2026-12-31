/**
 * Durable `fee_conversion_pending` retry queue + dyadic chunked fee
 * conversion.
 *
 * Failure modes enumerated before the code:
 *  - migration is not idempotent or corrupts the DB (quick_check must stay ok,
 *    reopen must not duplicate the version or drop queued rows);
 *  - a failed claimed-fee leg is not enqueued (stranded tokens), or an
 *    `unresolved` leg IS enqueued (double-sell risk);
 *  - upsert of the same position/pool/mint loses atomic remainder instead of
 *    summing it;
 *  - >100bps impact failures never shrink the sale (tokens stay stuck), or a
 *    transient error needlessly slices the sale;
 *  - a partial chunk does not update amount_atomic/estimated_usd/status, or a
 *    successful retry double-counts gross fees;
 *  - repeated failures never terminalize (infinite retry) or crash the cycle.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "../engine/harness-contracts.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { program } from "../engine/program.js";
import { DbService, type AdapterApi } from "../engine/services.js";
import { createDatabase } from "../engine/db.js";
import {
  createFeeConversionQueueStore,
  feeConversionProbeChunks,
  feeConversionQueueMigration,
  isFeeConversionSliceError,
} from "../engine/db/fee-conversion-queue.js";
import { AdapterError, SwapValidationError } from "../engine/errors.js";
import { summarizeFeeDisposition } from "../engine/fee-disposition.js";
import { SOL_MINT } from "../engine/constants.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const POOL = "FeeConversionQueuePool1111111111111111111111111";
const POS_ID = "fee-queue-pos";
const MEME_MINT = "FakeToken1111111111111111111111111111111111";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "prism-fee-queue-"));
  tmpDirs.push(dir);
  return join(dir, "prism.db");
}

function impactError(): Error {
  return new SwapValidationError({
    stage: "quote",
    reason: "price_impact_exceeded",
    message: "Swap price impact exceeds 100bps",
  });
}

function failedLeg(error: string) {
  return {
    mint: MEME_MINT,
    amountAtomic: "100",
    status: "failed" as const,
    outputAtomic: null,
    signature: null,
    error,
    inputUsd: 5,
  };
}

function queueConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    paperTrading: false,
    paperPortfolioUsd: 10_000,
    scanIntervalMs: 300,
    feeClaimIntervalMs: 10_000_000,
    autoCompoundFees: false,
    feeDestination: "accumulate-sol",
    harvestMinNetUsd: 0,
    harvestMaxCostPct: 10,
    harvestTxCostUsdEst: 0.001,
    maxOpenPositions: 5,
    maxPositionsPerPool: 2,
    minPoolTvlUsd: 10_000,
    maxPerPoolAllocationPct: 0.4,
    farmRewardsEnabled: false,
    watchlistPools: [POOL],
    autoUpdate: false,
    solPriceUsd: 150,
    jupiterTokenRiskEnabled: false,
    geckoTerminalEnabled: false,
    dexscreenerEnabled: false,
    defillamaEnabled: false,
    marketScanEnabled: false,
    ...overrides,
  };
}

interface QueueHarnessInput {
  readonly legStatus: "failed" | "unresolved";
  readonly memoryRecorded?: Array<{ category: string; content: string }>;
  readonly convertFeeTokenAmount?: (input: {
    readonly mint: string;
    readonly amountAtomic: bigint;
    readonly destination: "accumulate-quote" | "accumulate-sol";
    readonly onBroadcast?: (signature: string) => Effect.Effect<void, never>;
  }) => Effect.Effect<
    {
      readonly mint: string;
      readonly amountAtomic: string;
      readonly destination: "accumulate-quote" | "accumulate-sol";
      readonly targetMint: string;
      readonly signature: string | null;
      readonly outputAtomic: bigint | null;
      readonly outputUsd: number | null;
    },
    Error
  >;
  readonly getConfirmedSwapTokenOutput?: (
    signature: string,
    mint: string,
  ) => Effect.Effect<bigint | null, never>;
}

function makeQueueLayer(input: QueueHarnessInput) {
  const convertClaimedFees = vi.fn(() =>
    Effect.fail(
      new AdapterError({
        message: "No supported fee token was converted",
        poolAddress: POOL,
        legResults: [
          {
            ...failedLeg("Swap price impact exceeds 100bps"),
            status: input.legStatus,
            ...(input.legStatus === "unresolved"
              ? { signature: "unresolved-swap-sig" }
              : { signature: null }),
          },
        ],
      }),
    ),
  );
  const baseAdapterOverrides = {
    hasWallet: () => true,
    getWalletAddress: () => "QueueWallet111111111111111111111111111111111",
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [MEME_MINT]: 0.05 }),
    getAllWalletPositions: () =>
      Effect.succeed([
        {
          positionPubKey: POS_ID,
          poolAddress: POOL,
          lowerBinId: 4980,
          upperBinId: 5020,
        },
      ]),
    getPositions: () =>
      Effect.succeed([{ id: POS_ID, poolAddress: POOL, lowerBinId: 4980, upperBinId: 5020 }]),
    getPositionValueUsd: () => Effect.succeed(1_000),
    getClaimableFeesUsd: () => Effect.succeed(5),
    claimRewards: () =>
      Effect.succeed({
        skipped: true,
        skipReason: "no pending rewards",
        rewards: [],
        txSignatures: [],
      }),
    claimFees: () =>
      Effect.succeed({
        feeX: 0,
        feeY: 100,
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 100,
        txSignature: "claim-tx",
        netFeesUsd: 5,
      }),
    convertClaimedFees,
  } satisfies Partial<AdapterApi>;
  let adapterOverrides: Partial<AdapterApi> = { ...baseAdapterOverrides };
  if (input.convertFeeTokenAmount !== undefined) {
    adapterOverrides = { ...adapterOverrides, convertFeeTokenAmount: input.convertFeeTokenAmount };
  }
  if (input.getConfirmedSwapTokenOutput !== undefined) {
    adapterOverrides = {
      ...adapterOverrides,
      getConfirmedSwapTokenOutput: input.getConfirmedSwapTokenOutput,
    };
  }
  const baseLayerOptions: Parameters<typeof makeTestLayer>[0] = {
    dbPath: tempDbPath(),
    adapter: makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenY: MEME_MINT,
          tvlUsd: 100_000,
          fees24hUsd: 100,
        }),
      },
      adapterOverrides,
    ),
    configOverrides: queueConfig(),
    datapi: {
      getPoolData: (addr: string) =>
        Effect.succeed(addr === POOL ? makeDatapiStats({ address: POOL }) : null),
    },
  };
  const layer =
    input.memoryRecorded === undefined
      ? makeTestLayer(baseLayerOptions)
      : makeTestLayer({ ...baseLayerOptions, memoryRecorded: input.memoryRecorded });
  return { layer, convertClaimedFees };
}

async function seedAndRunCycle(
  layer: ReturnType<typeof makeTestLayer>,
  options: { readonly forceDue?: boolean } = {},
) {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    const existing = yield* db.getPosition(POS_ID);
    if (existing == null) {
      yield* db.savePosition({
        ...makePosition({
          poolAddress: POOL,
          positionPubKey: POS_ID,
          positionId: POS_ID,
          lastFeeClaimAt: 0,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          timestamp: Date.now() - 3_600_000,
        }),
      });
    }
    if (options.forceDue === true) {
      // SAFETY: DbLive's `db.db` is the bun:sqlite handle; raw UPDATE makes the
      // scheduled retry due now instead of waiting the 1-minute backoff.
      const raw = db.db as { run: (sql: string) => void };
      raw.run("UPDATE fee_conversion_pending SET next_retry_at = 0");
    }
    yield* runProgramCycle(program, {
      cycles: 2,
      fallbackMs: 4_000,
      requireCycleComplete: true,
    });
    const saved = yield* db.getPosition(POS_ID);
    const events = yield* db.getPositionEvents(POOL);
    const pending = yield* db.listFeeConversionPending!();
    return { saved, events, pending };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          saved: PositionRecord | undefined;
          events: ReadonlyArray<{
            event: string;
            valueUsd: number | null;
            feesUsd: number | null;
            metadata: string | null;
          }>;
          pending: ReadonlyArray<{
            id: string;
            amountAtomic: string;
            estimatedUsd: number | null;
            attempts: number;
            maxAttempts: number;
            lastError: string | null;
            status: string;
            nextRetryAt: number;
          }>;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

const EventMetadataSchema = Schema.Struct({
  kind: Schema.optional(Schema.String),
  disposition: Schema.optional(Schema.String),
  bookedNetFeesUsd: Schema.optional(Schema.Number),
  outputUsd: Schema.optional(Schema.Number),
  conversionShortfallUsd: Schema.optional(Schema.Number),
  retryId: Schema.optional(Schema.String),
  retryStatus: Schema.optional(Schema.String),
  retryChunkAmountAtomic: Schema.optional(Schema.String),
});
type EventMetadata = typeof EventMetadataSchema.Type;

function metadataOf(raw: string | null): Partial<EventMetadata> {
  try {
    return Schema.decodeUnknownSync(EventMetadataSchema)(JSON.parse(raw ?? "{}"));
  } catch {
    return {};
  }
}

describe("fee_conversion_pending migration (v58)", () => {
  it("creates the table idempotently and keeps PRAGMA quick_check=ok", () => {
    const dbPath = tempDbPath();
    const db = createDatabase(dbPath);
    try {
      expect(db.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
        v: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(db.query("PRAGMA user_version").get()).toEqual({
        user_version: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      // SAFETY: PRAGMA table_info returns one row per column with a `name` field.
      const columns = (
        db.query("PRAGMA table_info(fee_conversion_pending)").all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(columns).toEqual([
        "id",
        "position_id",
        "pool_address",
        "mint",
        "amount_atomic",
        "estimated_usd",
        "attempts",
        "max_attempts",
        "last_error",
        "status",
        "created_at",
        "updated_at",
        "next_retry_at",
        "tx_signature",
        "inflight_amount_atomic",
        "claim_owner",
        "claim_expires_at",
      ]);
      expect(db.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });

      // Re-running the migration up() is a no-op (idempotent).
      feeConversionQueueMigration.up(db);
      feeConversionQueueMigration.up(db);
      expect(db.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });

      const store = createFeeConversionQueueStore(db);
      const row = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 100n,
          estimatedUsd: 5,
          error: "Swap price impact exceeds 100bps",
          nowMs: 1_000,
        }),
      );
      expect(row.status).toBe("pending");
      expect(row.amountAtomic).toBe("100");
    } finally {
      db.close();
    }

    // Reopen: migrations are idempotent, version stays 58, queued row survives.
    const reopened = createDatabase(dbPath);
    try {
      expect(reopened.query("SELECT MAX(version) AS v FROM _migrations").get()).toEqual({
        v: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      });
      expect(reopened.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
      const store = createFeeConversionQueueStore(reopened);
      const rows = Effect.runSync(store.listFeeConversionPending());
      expect(rows).toHaveLength(1);
      expect(rows[0]!.amountAtomic).toBe("100");
    } finally {
      reopened.close();
    }
  });
});

describe("fee-conversion queue pure helpers", () => {
  it("plans full -> 50% -> 25% dyadic chunks and skips unusable duplicates", async () => {
    expect(await feeConversionProbeChunks(100n)).toEqual([100n, 50n, 25n]);
    expect(await feeConversionProbeChunks(3n)).toEqual([3n, 1n]);
    expect(await feeConversionProbeChunks(1n)).toEqual([1n]);
    expect(await feeConversionProbeChunks(0n)).toEqual([]);
  });

  it("classifies impact and Jupiter slippage (6001) failures as chunk-worthy slices", () => {
    const instruction6001 = new Error(
      'swapToken failed: Error: {"InstructionError":[3,{"Custom":6001}]}',
    );
    expect(isFeeConversionSliceError(instruction6001)).toBe(true);
    expect(
      isFeeConversionSliceError(
        new AdapterError({
          message: "Failed to convert pending fee token",
          cause: new Error('Swap simulation failed: {"InstructionError":[2,{"Custom":6001}]}'),
        }),
      ),
    ).toBe(true);
    expect(isFeeConversionSliceError(new Error("custom program error: 0x1771"))).toBe(true);
    expect(isFeeConversionSliceError(new Error("SlippageToleranceExceeded"))).toBe(true);
    expect(
      isFeeConversionSliceError(
        new Error("Swap simulation output 0 lamports below quoted minimumOutAmountAtomic 213415"),
      ),
    ).toBe(true);
    expect(isFeeConversionSliceError(impactError())).toBe(true);
    expect(
      isFeeConversionSliceError(new AdapterError({ message: "failed", cause: impactError() })),
    ).toBe(true);
    expect(isFeeConversionSliceError(new Error("Swap price impact exceeds 100bps"))).toBe(true);
    expect(isFeeConversionSliceError(new Error("Jupiter 429 rate limited"))).toBe(false);
    expect(isFeeConversionSliceError(new AdapterError({ message: "network down" }))).toBe(false);
    expect(isFeeConversionSliceError(null)).toBe(false);
  });
});

describe("fee-conversion queue repository", () => {
  function freshStore() {
    const db = createDatabase(":memory:");
    return { db, store: createFeeConversionQueueStore(db) };
  }

  it("enqueues with bounded attempts and upserts the same active leg additively", () => {
    const { db, store } = freshStore();
    try {
      const first = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 100n,
          estimatedUsd: 5,
          error: "impact 150bps",
          nowMs: 1_000,
        }),
      );
      expect(first).toMatchObject({
        amountAtomic: "100",
        estimatedUsd: 5,
        attempts: 0,
        maxAttempts: 6,
        status: "pending",
        lastError: "impact 150bps",
        createdAt: 1_000,
        updatedAt: 1_000,
        nextRetryAt: 61_000,
      });
      const merged = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 40n,
          estimatedUsd: 2,
          error: "impact 200bps",
          nowMs: 2_000,
        }),
      );
      expect(merged.id).toBe(first.id);
      expect(merged.amountAtomic).toBe("140");
      expect(merged.estimatedUsd).toBe(7);
      expect(merged.lastError).toBe("impact 200bps");
      expect(merged.updatedAt).toBe(2_000);
      expect(merged.attempts).toBe(0);
      expect(Effect.runSync(store.listFeeConversionPending())).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("marks partial -> converted on dyadic chunk successes and resets attempts on progress", () => {
    const { db, store } = freshStore();
    try {
      const row = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 100n,
          estimatedUsd: 5,
          error: "impact",
          nowMs: 1_000,
        }),
      );
      const partial = Effect.runSync(
        store.recordFeeConversionAttempt({
          id: row.id,
          nowMs: 62_000,
          outcome: { kind: "converted", convertedAmountAtomic: 50n },
        }),
      );
      expect(partial).toMatchObject({
        amountAtomic: "50",
        estimatedUsd: 2.5,
        status: "partial",
        attempts: 0,
        lastError: null,
        nextRetryAt: 122_000,
      });
      const converted = Effect.runSync(
        store.recordFeeConversionAttempt({
          id: row.id,
          nowMs: 123_000,
          outcome: { kind: "converted", convertedAmountAtomic: 50n },
        }),
      );
      expect(converted).toMatchObject({
        amountAtomic: "0",
        estimatedUsd: 0,
        status: "converted",
        attempts: 0,
        nextRetryAt: 0,
      });
      // Converted rows are not due and ignore further attempts.
      expect(Effect.runSync(store.listDueFeeConversionPending({ nowMs: 999_999 }))).toEqual([]);
      const after = Effect.runSync(
        store.recordFeeConversionAttempt({
          id: row.id,
          nowMs: 124_000,
          outcome: { kind: "failed", error: "late" },
        }),
      );
      expect(after?.status).toBe("converted");
    } finally {
      db.close();
    }
  });

  it("revives the retry budget when a new claimed amount merges into a failing row", () => {
    const { db, store } = freshStore();
    try {
      const row = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 100n,
          estimatedUsd: 5,
          error: "quote failed: 400",
          nowMs: 1_000,
        }),
      );
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        Effect.runSync(
          store.recordFeeConversionAttempt({
            id: row.id,
            nowMs: 1_000 + attempt * 60_000,
            outcome: { kind: "failed", error: "quote failed: 400" },
          }),
        );
      }
      const spent = Effect.runSync(store.listFeeConversionPending())[0]!;
      expect(spent.attempts).toBe(4);
      const merged = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 122_542_224n,
          estimatedUsd: 0.345,
          error: "swap simulation failed",
          nowMs: 5_000_000,
        }),
      );
      expect(merged.id).toBe(row.id);
      expect(merged.amountAtomic).toBe((122_542_224n + 100n).toString());
      expect(merged.attempts).toBe(0);
      expect(merged.nextRetryAt).toBe(5_060_000);
    } finally {
      db.close();
    }
  });

  it("backs off exponentially and terminalizes cleanly after max_attempts", () => {
    const { db, store } = freshStore();
    try {
      const row = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 100n,
          estimatedUsd: 5,
          error: "impact",
          nowMs: 0,
        }),
      );
      let nowMs = 60_000;
      let lastRetryAt = row.nextRetryAt;
      let record = row;
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        const updated = Effect.runSync(
          store.recordFeeConversionAttempt({
            id: row.id,
            nowMs,
            outcome: { kind: "failed", error: `attempt ${attempt} impact` },
          }),
        );
        expect(updated).not.toBeNull();
        record = updated!;
        expect(record.attempts).toBe(attempt);
        expect(record.lastError).toBe(`attempt ${attempt} impact`);
        if (attempt < 6) {
          expect(record.status).toBe("pending");
          expect(record.nextRetryAt).toBeGreaterThan(lastRetryAt);
          lastRetryAt = record.nextRetryAt;
          nowMs = record.nextRetryAt;
        }
      }
      expect(record.status).toBe("terminal");
      expect(record.nextRetryAt).toBe(0);
      expect(Effect.runSync(store.listDueFeeConversionPending({ nowMs: 9_999_999 }))).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("claimed-fee failure -> durable retry queue (program integration)", () => {
  it("enqueues >100bps failed legs, retries with 50% chunk -> partial -> converted, never double-counts", async () => {
    const attempted: bigint[] = [];
    const convertFeeTokenAmount = vi.fn(
      (input: {
        readonly mint: string;
        readonly amountAtomic: bigint;
        readonly destination: "accumulate-quote" | "accumulate-sol";
      }) => {
        attempted.push(input.amountAtomic);
        if (input.amountAtomic > 60n) return Effect.fail(impactError());
        return Effect.succeed({
          mint: input.mint,
          amountAtomic: input.amountAtomic.toString(),
          destination: input.destination,
          targetMint: SOL_MINT,
          signature: `retry-swap-${attempted.length}`,
          outputAtomic: 1_000_000n,
          outputUsd: 2.45,
        });
      },
    );
    const { layer } = makeQueueLayer({ legStatus: "failed", convertFeeTokenAmount });

    const first = await seedAndRunCycle(layer);
    expect(first.pending).toHaveLength(1);
    expect(first.pending[0]).toMatchObject({
      amountAtomic: "100",
      estimatedUsd: 5,
      attempts: 0,
      maxAttempts: 6,
      status: "pending",
      lastError: "Swap price impact exceeds 100bps",
    });
    expect(
      first.events.some(
        (event) =>
          event.metadata !== null && metadataOf(event.metadata).kind === "fee_conversion_failure",
      ),
    ).toBe(true);
    expect(convertFeeTokenAmount).not.toHaveBeenCalled();

    const second = await seedAndRunCycle(layer, { forceDue: true });
    // Full size breached 100bps -> 50% chunk cleared the cap.
    expect(attempted).toEqual([100n, 50n]);
    expect(second.pending[0]).toMatchObject({
      amountAtomic: "50",
      estimatedUsd: 2.5,
      attempts: 0,
      status: "partial",
    });
    const partialEvent = second.events
      .filter(
        (event) =>
          event.metadata !== null &&
          metadataOf(event.metadata).kind === "fee_accumulation" &&
          metadataOf(event.metadata).retryId !== undefined,
      )
      .at(-1);
    expect(partialEvent).toBeDefined();
    const partialMeta = metadataOf(partialEvent?.metadata ?? null);
    expect(partialMeta.disposition).toBe("converted_sol");
    expect(partialMeta.bookedNetFeesUsd).toBeCloseTo(2.5, 6);
    expect(partialMeta.outputUsd).toBeCloseTo(2.45, 6);
    expect(partialMeta.conversionShortfallUsd).toBeCloseTo(0.05, 6);
    expect(partialMeta.retryStatus).toBe("partial");
    expect(partialMeta.retryChunkAmountAtomic).toBe("50");
    expect(second.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(4.95, 6);

    const third = await seedAndRunCycle(layer, { forceDue: true });
    expect(attempted).toEqual([100n, 50n, 50n]);
    expect(third.pending[0]).toMatchObject({
      amountAtomic: "0",
      estimatedUsd: 0,
      status: "converted",
    });
    expect(third.saved?.cumulativeFeesClaimedUsd).toBeCloseTo(4.9, 6);

    const summary = summarizeFeeDisposition(third.events);
    // Gross claimed fees stay $5 (the retries book conversions, never new
    // income), and both chunks together realize the full failed leg.
    expect(summary.claimedFeesUsd).toBeCloseTo(5, 6);
    expect(summary.convertedFeesBookedUsd).toBeCloseTo(5, 6);
    expect(summary.convertedToSolUsd).toBeCloseTo(4.9, 6);
    expect(summary.conversionShortfallUsd).toBeCloseTo(0.1, 6);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(0, 6);
  }, 30_000);

  it("slices a Jupiter 6001 slippage failure down to a chunk that fills", async () => {
    const attempted: bigint[] = [];
    const slippageError = () =>
      new SwapValidationError({
        stage: "simulate",
        reason: "simulation_failed",
        message:
          'Swap simulation failed: {"InstructionError":[3,{"Custom":6001}]}; logs: Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 failed: custom program error: 0x1771',
      });
    const convertFeeTokenAmount = vi.fn(
      (input: {
        readonly mint: string;
        readonly amountAtomic: bigint;
        readonly destination: "accumulate-quote" | "accumulate-sol";
      }) => {
        attempted.push(input.amountAtomic);
        if (input.amountAtomic > 25n) return Effect.fail(slippageError());
        return Effect.succeed({
          mint: input.mint,
          amountAtomic: input.amountAtomic.toString(),
          destination: input.destination,
          targetMint: SOL_MINT,
          signature: `slippage-swap-${attempted.length}`,
          outputAtomic: 1_000_000n,
          outputUsd: 0.2,
        });
      },
    );
    const { layer } = makeQueueLayer({ legStatus: "failed", convertFeeTokenAmount });

    const first = await seedAndRunCycle(layer);
    expect(first.pending).toHaveLength(1);
    expect(first.pending[0]).toMatchObject({ amountAtomic: "100", attempts: 0 });
    expect(convertFeeTokenAmount).not.toHaveBeenCalled();

    const second = await seedAndRunCycle(layer, { forceDue: true });
    // Full 100 -> half 50 -> quarter 25: the 6001 slippage error slices like
    // an impact refusal instead of re-quoting the oversized swap until terminal.
    expect(attempted).toEqual([100n, 50n, 25n]);
    expect(second.pending[0]).toMatchObject({
      amountAtomic: "75",
      status: "partial",
      attempts: 0,
    });
  }, 30_000);

  it("terminalizes a persistently failing retry without crashing the cycle", async () => {
    const memory: Array<{ category: string; content: string }> = [];
    const convertFeeTokenAmount = vi.fn(
      (_input: {
        readonly mint: string;
        readonly amountAtomic: bigint;
        readonly destination: "accumulate-quote" | "accumulate-sol";
      }) => Effect.fail(new Error("Jupiter 429 rate limited")),
    );
    const { layer } = makeQueueLayer({
      legStatus: "failed",
      memoryRecorded: memory,
      convertFeeTokenAmount,
    });

    const first = await seedAndRunCycle(layer);
    expect(first.pending).toHaveLength(1);
    expect(first.pending[0]!.status).toBe("pending");

    // Drive the row to its final retry budget: max_attempts=1 makes the next
    // failing retry terminal, proving the processor terminalizes cleanly.
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // SAFETY: DbLive's `db.db` is the bun:sqlite handle; raw UPDATE sets the
      // row due now and shortens the retry budget for this test.
      const raw = db.db as { run: (sql: string) => void };
      raw.run(
        "UPDATE fee_conversion_pending SET next_retry_at = 0, max_attempts = 1 WHERE status = 'pending'",
      );
      yield* runProgramCycle(program, {
        cycles: 2,
        fallbackMs: 4_000,
        requireCycleComplete: true,
      });
      return yield* db.listFeeConversionPending!();
    });
    const rows = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            status: string;
            attempts: number;
            lastError: string | null;
            nextRetryAt: number;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "terminal",
      attempts: 1,
      lastError: "Jupiter 429 rate limited",
      nextRetryAt: 0,
    });
    // Transient errors do not trigger dyadic slicing: one full-size attempt.
    expect(convertFeeTokenAmount).toHaveBeenCalledTimes(1);
    expect(convertFeeTokenAmount.mock.calls[0]?.[0]?.amountAtomic).toBe(100n);
    // The terminal state leaves a warning memory entry and the row is no
    // longer due.
    expect(
      memory.some((entry) => entry.content.includes("Fee conversion terminal after 1 attempts")),
    ).toBe(true);
  }, 30_000);

  it("resolves a persisted broadcast signature on retry instead of re-selling", async () => {
    const calls: bigint[] = [];
    let resolveCalls = 0;
    const convertFeeTokenAmount = vi.fn(
      (input: {
        readonly mint: string;
        readonly amountAtomic: bigint;
        readonly destination: "accumulate-quote" | "accumulate-sol";
        readonly onBroadcast?: (signature: string) => Effect.Effect<void, never>;
      }): Effect.Effect<
        {
          readonly mint: string;
          readonly amountAtomic: string;
          readonly destination: "accumulate-quote" | "accumulate-sol";
          readonly targetMint: string;
          readonly signature: string | null;
          readonly outputAtomic: bigint | null;
          readonly outputUsd: number | null;
        },
        Error
      > => {
        calls.push(input.amountAtomic);
        return Effect.gen(function* () {
          if (input.onBroadcast !== undefined) {
            yield* input.onBroadcast("sig-broadcast");
          }
          return yield* Effect.fail(new Error("simulated crash after broadcast"));
        });
      },
    );
    const getConfirmedSwapTokenOutput = vi.fn(() => {
      resolveCalls += 1;
      return Effect.succeed(50n);
    });
    const { layer } = makeQueueLayer({
      legStatus: "failed",
      convertFeeTokenAmount,
      getConfirmedSwapTokenOutput,
    });
    const first = await seedAndRunCycle(layer);
    expect(first.pending).toHaveLength(1);
    expect(first.pending[0]!.status).toBe("pending");
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // SAFETY: DbLive's `db.db` is the bun:sqlite handle; raw UPDATE makes the
      // backed-off retry due now.
      const raw = db.db as { run: (sql: string) => void };
      for (let pass = 0; pass < 2; pass += 1) {
        raw.run("UPDATE fee_conversion_pending SET next_retry_at = 0");
        yield* runProgramCycle(program, {
          cycles: 2,
          fallbackMs: 4_000,
          requireCycleComplete: true,
        });
      }
      return yield* db.listFeeConversionPending!();
    });
    const rows = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{ status: string; amountAtomic: string; attempts: number }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(calls).toEqual([100n]);
    expect(resolveCalls).toBe(1);
    expect(rows[0]).toMatchObject({ status: "converted", amountAtomic: "0", attempts: 0 });
  }, 30_000);

  it("does not enqueue an unresolved conversion leg (swap may still land)", async () => {
    const { layer } = makeQueueLayer({ legStatus: "unresolved" });
    const first = await seedAndRunCycle(layer);
    expect(first.pending).toEqual([]);
    expect(
      first.events.some(
        (event) =>
          event.metadata !== null &&
          metadataOf(event.metadata).kind === "fee_conversion_unresolved",
      ),
    ).toBe(true);
  }, 30_000);
});

describe("fee_conversion_pending in-flight claim", () => {
  it("claims a due row once; a rival fails until the lease expires", () => {
    const dbPath = tempDbPath();
    const db = createDatabase(dbPath);
    try {
      const store = createFeeConversionQueueStore(db);
      const row = Effect.runSync(
        store.enqueueFeeConversionPending({
          positionId: POS_ID,
          poolAddress: POOL,
          mint: MEME_MINT,
          amountAtomic: 100n,
          estimatedUsd: 5,
          error: "Swap price impact exceeds 100bps",
          nowMs: 1_000,
        }),
      );
      const claimA = Effect.runSync(
        store.claimFeeConversionPending({
          id: row.id,
          owner: "worker-a",
          nowMs: 61_000,
          leaseExpiresAt: 70_000,
        }),
      );
      const claimB = Effect.runSync(
        store.claimFeeConversionPending({
          id: row.id,
          owner: "worker-b",
          nowMs: 62_000,
          leaseExpiresAt: 72_000,
        }),
      );
      Effect.runSync(
        store.markFeeConversionPendingBroadcast({
          id: row.id,
          owner: "worker-a",
          signature: "sig-inflight",
          inflightAmountAtomic: "100",
          nowMs: 62_000,
        }),
      );
      const stored = Effect.runSync(store.listFeeConversionPending());
      const claimAfterExpiry = Effect.runSync(
        store.claimFeeConversionPending({
          id: row.id,
          owner: "worker-b",
          nowMs: 70_000,
          leaseExpiresAt: 80_000,
        }),
      );
      expect(claimA).toBe(true);
      expect(claimB).toBe(false);
      expect(stored[0]?.txSignature).toBe("sig-inflight");
      expect(claimAfterExpiry).toBe(true);
    } finally {
      db.close();
    }
  });
});
