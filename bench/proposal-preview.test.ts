/**
 * E2E + unit: rich proposal preview (quantized bin geometry, costs, effective
 * guards) and the stale-price recheck on `prism approve`.
 *
 * Failure modes this suite exists for:
 * - the preview reports an unquantized/flat percentage instead of the true
 *   `(1 + binStep/10_000)^(bin - active)` boundary;
 * - deposit mode disagrees with the range/active-bin geometry;
 * - the effective loss cap ignores the single-sided override or a disabled 0;
 * - a proposal previewed at one price is approved after a >5% move without
 *   `--force` (the human boundary rubber-stamps a stale intent);
 * - `--preview` silently inserts a row;
 * - the preview anchor outlives its proposal row (metadata leak).
 *
 * Verifiable artifact: bench/tmp-e2e/proposal-preview-journey.json.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { createDatabase } from "../engine/db.js";
import { createSnapshotStore } from "../engine/db/snapshots.js";
import { DbLive } from "../engine/db-service.js";
import { buildProposalPreview, evaluateProposalStaleness } from "../engine/proposal-preview.js";
import {
  parseProposalPreviewSnapshot,
  proposalPreviewMetadataKey,
  serializeProposalPreviewSnapshot,
} from "../engine/proposal-preview-anchor.js";
import { DbService, type DbApi } from "../engine/services.js";
import type { AgentProposal, PoolSnapshot } from "../engine/types.js";
import { makeBinArray } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const POOL_2 = "So11111111111111111111111111111111111111112";

const PREVIEW_ENV = {
  ENTRY_RANGE_HALF_WIDTH_BINS: "10",
  MIN_RANGE_HALF_WIDTH_PCT: "0",
  VOLATILITY_ADAPTIVE_RANGES: "false",
  MAX_POSITION_LOSS_PCT: "0.4",
  TRAILING_STOP_PCT: "0.08",
  TAKE_PROFIT_ENABLED: "true",
  TAKE_PROFIT_PCT: "0.12",
  PAPER_TRADING: "true",
} satisfies Record<string, string>;

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function stripAnsi(text: string): string {
  // oxlint-disable-next-line no-control-regex -- ANSI CSI sequences start with ESC (0x1b); stripping color codes is the point.
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function makeEnv(isolatedHome: string) {
  const entries = Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: path.join(isolatedHome, "install"),
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
    SQLITE_DB_PATH: path.join(isolatedHome, "prism.db"),
    AGENT_PROPOSAL_MODE: "supervised",
    ...PREVIEW_ENV,
  }).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return Object.fromEntries(entries);
}

function poolSnapshot(input: {
  readonly poolAddress: string;
  readonly timestamp: number;
  readonly currentPrice: number;
  readonly activeBinId: number;
}): PoolSnapshot {
  return {
    poolAddress: input.poolAddress,
    timestamp: input.timestamp,
    activeBinId: input.activeBinId,
    tvlUsd: 1_000_000,
    volume24hUsd: 250_000,
    fees24hUsd: 1_000,
    apr: 36.5,
    currentPrice: input.currentPrice,
    binStep: 25,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(input.activeBinId),
    statsSource: "datapi",
  };
}

function savePoolSnapshot(dbPath: string, snapshot: PoolSnapshot): void {
  const db = createDatabase(dbPath);
  try {
    Effect.runSync(createSnapshotStore(db).saveSnapshot(snapshot));
  } finally {
    db.close();
  }
}

interface PreviewGeometryEnvelope {
  readonly lowerBinId?: number;
  readonly upperBinId?: number;
  readonly binCount?: number;
  readonly binStep?: number;
  readonly activeBinId?: number;
  readonly currentPrice?: number;
  readonly pctBelowSpot?: number | null;
  readonly pctAboveSpot?: number | null;
  readonly depositMode?: string;
  readonly source?: string;
}

interface PreviewEnvelope {
  readonly action?: string;
  readonly poolSymbol?: string | null;
  readonly mode?: string;
  readonly positionSizeUsd?: number | null;
  readonly estimatedRentSol?: number;
  readonly recommendedReserveSol?: number;
  readonly estimatedTxFeeUsd?: number | null;
  readonly estimatedSwapCostUsd?: number | null;
  readonly effectiveStopLossPct?: number | null;
  readonly trailingStopPct?: number | null;
  readonly takeProfitPct?: number | null;
  readonly geometry?: PreviewGeometryEnvelope | null;
  readonly warnings?: ReadonlyArray<string>;
  readonly previewSnapshot?: {
    readonly activeBinId?: number;
    readonly currentPrice?: number;
    readonly capturedAtMs?: number;
  } | null;
}

interface CliEnvelope {
  readonly ok?: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly message?: string;
  readonly remediation?: string;
  readonly proposalId?: string;
  readonly status?: string;
  readonly previewOnly?: boolean;
  readonly dryRun?: boolean;
  readonly previewSnapshotPersisted?: boolean;
  readonly preview?: PreviewEnvelope;
  readonly proposals?: ReadonlyArray<{
    readonly proposalId?: string;
    readonly status?: string;
  }>;
  readonly results?: ReadonlyArray<{
    readonly proposalId?: string;
    readonly status?: string;
    readonly code?: string;
  }>;
  readonly details?: {
    readonly preview?: { readonly currentPrice?: number };
    readonly latest?: { readonly currentPrice?: number } | null;
    readonly priceDriftPct?: number | null;
  };
}

interface CliResult {
  readonly exitCode: number;
  readonly envelope: CliEnvelope;
}

function runCli(env: Record<string, string>, args: ReadonlyArray<string>): CliResult {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const stdout = stripAnsi(decode(result.stdout));
  const lines = stdout.split("\n").filter((line) => line.trim().startsWith("{"));
  const last = lines[lines.length - 1];
  if (last === undefined) {
    throw new Error(
      `no JSON envelope on stdout for ${args.join(" ")}:\n${stdout.slice(-1500)}\nSTDERR:${decode(result.stderr).slice(-1500)}`,
    );
  }
  // SAFETY: envelopes are emitted by `printEnvelope` in cli/proposals.ts; each asserted field is checked below.
  const envelope = JSON.parse(last) as CliEnvelope;
  return { exitCode: result.exitCode ?? -1, envelope };
}

function runCliText(env: Record<string, string>, args: ReadonlyArray<string>) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    output: stripAnsi(decode(result.stdout) + decode(result.stderr)),
  };
}

function proposalJson(poolAddress: string): string {
  return JSON.stringify({
    action: "ENTER",
    poolAddress,
    confidence: 0.85,
    positionSizeUsd: 250,
    reasoning: "preview test pick",
  });
}

function makeProposal(proposalId: string, poolAddress: string): AgentProposal {
  const now = Date.now();
  return {
    proposalId,
    source: "cli",
    action: "ENTER",
    poolAddress,
    confidence: 0.8,
    positionSizeUsd: 100,
    reasoning: "anchor cleanup test",
    proposedAt: now,
    expiresAt: now + 1_800_000,
    status: "pending",
  };
}

const ANCHOR = { activeBinId: 5_000, currentPrice: 150, capturedAtMs: 1_000_000 };

describe("proposal preview (pure)", () => {
  it("reports exact quantized boundaries and two-sided deposit geometry", () => {
    const preview = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      positionSizeUsd: 250,
      entryRangeHalfWidthBins: 20,
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 150,
        binStep: 25,
        observedAtMs: 1_000_000,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
      },
      config: {
        harvestTxCostUsdEst: 0.001,
        runnerSwapCostPct: 0.005,
        maxPositionLossPct: 0.35,
      },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(preview.geometry).toMatchObject({
      lowerBinId: 4_980,
      upperBinId: 5_020,
      binCount: 41,
      binStep: 25,
      activeBinId: 5_000,
      currentPrice: 150,
      depositMode: "two-sided",
      source: "derived-config",
    });
    expect(preview.geometry?.pctBelowSpot).toBeCloseTo(Math.pow(1.0025, -20) - 1, 12);
    expect(preview.geometry?.pctAboveSpot).toBeCloseTo(Math.pow(1.0025, 20) - 1, 12);
    expect(preview.poolSymbol).toBe("SOL/USDC");
    expect(preview.previewSnapshot).toEqual({
      activeBinId: 5_000,
      currentPrice: 150,
      capturedAtMs: 1_000_000,
    });
  });

  it("classifies ranges wholly below/above market as single-sided Y/X", () => {
    const base = {
      action: "REBALANCE" as const,
      poolAddress: POOL,
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 150,
        binStep: 25,
        observedAtMs: 1_000_000,
      },
      config: {},
      paperTrading: true,
      nowMs: 1_000_000,
    };
    const below = buildProposalPreview({
      ...base,
      rebalanceParams: { lowerBinId: 4_960, upperBinId: 4_990 },
    });
    expect(below.geometry?.depositMode).toBe("single-sided-y");
    expect(below.geometry?.pctAboveSpot).toBeCloseTo(Math.pow(1.0025, -10) - 1, 12);

    const above = buildProposalPreview({
      ...base,
      rebalanceParams: { lowerBinId: 5_010, upperBinId: 5_040 },
    });
    expect(above.geometry?.depositMode).toBe("single-sided-x");
    expect(above.geometry?.pctBelowSpot).toBeCloseTo(Math.pow(1.0025, 10) - 1, 12);
  });

  it("prices the reserve breakdown and effective guards from config", () => {
    const preview = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      positionSizeUsd: 250,
      entryRangeHalfWidthBins: 10,
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 150,
        binStep: 25,
        observedAtMs: 1_000_000,
      },
      config: {
        maxPositionLossPct: 0.4,
        trailingStopPct: 0.08,
        takeProfitEnabled: true,
        takeProfitPct: 0.12,
        harvestTxCostUsdEst: 0.001,
        runnerSwapCostPct: 0.005,
        maxEntrySizeUsd: 500,
        minEntrySizeUsd: 10,
      },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(preview.estimatedRentSol).toBe(0.06);
    expect(preview.recommendedReserveSol).toBe(0.1);
    expect(preview.estimatedTxFeeUsd).toBe(0.001);
    expect(preview.estimatedSwapCostUsd).toBe(1.25);
    expect(preview.effectiveStopLossPct).toBe(0.4);
    expect(preview.trailingStopPct).toBe(0.08);
    expect(preview.takeProfitPct).toBe(0.12);
  });

  it("honors the single-sided loss cap override and disabled caps", () => {
    const snapshot = {
      activeBinId: 5_000,
      currentPrice: 150,
      binStep: 25,
      observedAtMs: 1_000_000,
    };
    const twoSided = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      entryRangeHalfWidthBins: 10,
      snapshot,
      config: { maxPositionLossPct: 0.4, singleSidedMaxPositionLossPct: 0.15 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(twoSided.effectiveStopLossPct).toBe(0.4);
    expect(twoSided.geometry?.depositMode).toBe("two-sided");

    const singleSided = buildProposalPreview({
      action: "REBALANCE",
      poolAddress: POOL,
      rebalanceParams: { lowerBinId: 4_960, upperBinId: 4_990 },
      snapshot,
      config: { maxPositionLossPct: 0.4, singleSidedMaxPositionLossPct: 0.15 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(singleSided.effectiveStopLossPct).toBe(0.15);

    const disabled = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      entryRangeHalfWidthBins: 10,
      snapshot,
      config: { maxPositionLossPct: 0 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(disabled.effectiveStopLossPct).toBeNull();
    expect(disabled.warnings).toContain(
      "No stop-loss configured (effective loss cap disabled): losses can run to zero.",
    );

    const codeDefault = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      entryRangeHalfWidthBins: 10,
      snapshot,
      config: {},
      paperTrading: false,
      nowMs: 1_000_000,
    });
    expect(codeDefault.effectiveStopLossPct).toBe(0.35);
    expect(codeDefault.warnings).toContain(
      "Live mode: approved execution can send an on-chain transaction.",
    );
  });

  it("surfaces range, size and snapshot warnings without fabricating geometry", () => {
    const wide = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      positionSizeUsd: 250,
      entryRangeHalfWidthBins: 40,
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 150,
        binStep: 25,
        observedAtMs: 1_000_000,
      },
      config: { maxEntrySizeUsd: 100, minEntrySizeUsd: 300, maxPositionLossPct: 0.35 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(wide.geometry?.binCount).toBe(81);
    expect(wide.warnings).toEqual(
      expect.arrayContaining([
        "Range spans 81 bins, above the 70-bin single-position cap: the on-chain initialize will fail.",
        "Position size $250.00 exceeds MAX_ENTRY_SIZE_USD $100.00: the engine caps the final size.",
        "Paper mode: approval never sends an on-chain transaction.",
      ]),
    );

    const noSnapshot = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      positionSizeUsd: 250,
      entryRangeHalfWidthBins: 10,
      snapshot: null,
      config: { maxPositionLossPct: 0.35 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(noSnapshot.geometry).toBeNull();
    expect(noSnapshot.previewSnapshot).toBeNull();
    expect(noSnapshot.warnings).toContain(
      "No pool snapshot recorded: preview omits bin geometry and can only warn, not verify the range.",
    );
  });

  it("warns about stale/unusable snapshots and over-wide rebalances", () => {
    const stale = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      entryRangeHalfWidthBins: 10,
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 150,
        binStep: 25,
        observedAtMs: 1_000_000,
      },
      config: { maxPositionLossPct: 0.35 },
      paperTrading: true,
      nowMs: 1_000_000 + 10 * 60_000,
    });
    expect(stale.warnings).toContain(
      "Latest pool snapshot is 10.0 min old: preview geometry may be stale; the approve recheck will use fresh drift.",
    );

    const unusable = buildProposalPreview({
      action: "ENTER",
      poolAddress: POOL,
      entryRangeHalfWidthBins: 10,
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 0,
        binStep: 25,
        observedAtMs: 1_000_000,
      },
      config: { maxPositionLossPct: 0.35 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(unusable.geometry).toBeNull();
    expect(unusable.previewSnapshot).toBeNull();
    expect(unusable.warnings).toContain(
      "Pool snapshot price is not usable: quantized range boundaries were not computed.",
    );

    const wideRebalance = buildProposalPreview({
      action: "REBALANCE",
      poolAddress: POOL,
      rebalanceParams: { lowerBinId: 4_900, upperBinId: 5_101 },
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 150,
        binStep: 25,
        observedAtMs: 1_000_000,
      },
      config: { maxRebalanceRangeBins: 200, maxPositionLossPct: 0.35 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(wideRebalance.geometry?.binCount).toBe(202);
    expect(wideRebalance.warnings).toContain(
      "Range spans 202 bins, above MAX_REBALANCE_RANGE_BINS (200): approval will be rejected.",
    );

    const edge = buildProposalPreview({
      action: "REBALANCE",
      poolAddress: POOL,
      rebalanceParams: { lowerBinId: 5_000, upperBinId: 5_020 },
      snapshot: {
        activeBinId: 5_000,
        currentPrice: 150,
        binStep: 25,
        observedAtMs: 1_000_000,
      },
      config: { maxPositionLossPct: 0.35 },
      paperTrading: true,
      nowMs: 1_000_000,
    });
    expect(edge.geometry?.depositMode).toBe("single-sided-x");
    expect(edge.warnings).toContain(
      "Active bin sits on a range edge: the two-sided deposit guard requires strict containment.",
    );
  });

  it("round-trips the durable anchor and rejects junk", () => {
    const serialized = serializeProposalPreviewSnapshot(ANCHOR);
    expect(parseProposalPreviewSnapshot(serialized)).toEqual(ANCHOR);
    expect(parseProposalPreviewSnapshot(null)).toBeNull();
    expect(parseProposalPreviewSnapshot("not json")).toBeNull();
    expect(
      parseProposalPreviewSnapshot(JSON.stringify({ ...ANCHOR, activeBinId: 1.5 })),
    ).toBeNull();
    expect(parseProposalPreviewSnapshot(JSON.stringify({ ...ANCHOR, currentPrice: 0 }))).toBeNull();
    expect(proposalPreviewMetadataKey("abc")).toBe("proposal_preview:abc");
  });
});

describe("evaluateProposalStaleness (pure)", () => {
  const previewSnapshot = ANCHOR;
  type StalenessResult = ReturnType<typeof evaluateProposalStaleness>;

  function expectFresh(
    verdict: StalenessResult,
  ): Extract<StalenessResult, { readonly stale: false }> {
    if (verdict.stale) throw new Error(`expected fresh, got ${verdict.code}`);
    return verdict;
  }

  it("passes within the drift limit and reports drift/bin movement", () => {
    const verdict = expectFresh(
      evaluateProposalStaleness({
        previewSnapshot,
        latestSnapshot: { activeBinId: 5_003, currentPrice: 153, observedAtMs: 1_030_000 },
        nowMs: 1_030_000,
      }),
    );
    expect(verdict.stale).toBe(false);
    expect(verdict.priceDriftPct).toBeCloseTo(0.02, 12);
    expect(verdict.binDrift).toBe(3);
    expect(verdict.ageMs).toBe(30_000);
    expect(verdict.note).toBeNull();
  });

  it("refuses a >5% price move with price_moved_preview_again", () => {
    const verdict = evaluateProposalStaleness({
      previewSnapshot,
      latestSnapshot: { activeBinId: 5_005, currentPrice: 168, observedAtMs: 1_030_000 },
      nowMs: 1_030_000,
    });
    expect(verdict.stale).toBe(true);
    if (!verdict.stale) throw new Error("expected stale");
    expect(verdict.code).toBe("price_moved_preview_again");
    expect(verdict.priceDriftPct).toBeCloseTo(0.12, 12);
    expect(verdict.binDrift).toBe(5);
    expect(verdict.reason).toContain("12.00%");
    expect(verdict.reason).toContain("150.00");
    expect(verdict.reason).toContain("168.00");
  });

  it("accepts a larger explicit drift allowance", () => {
    const verdict = evaluateProposalStaleness({
      previewSnapshot,
      latestSnapshot: { activeBinId: 5_005, currentPrice: 168, observedAtMs: 1_030_000 },
      nowMs: 1_030_000,
      maxPriceDriftPct: 0.2,
    });
    expect(verdict.stale).toBe(false);
    expect(verdict.priceDriftPct).toBeCloseTo(0.12, 12);
  });

  it("refuses an expired preview with preview_expired", () => {
    const verdict = evaluateProposalStaleness({
      previewSnapshot,
      latestSnapshot: { activeBinId: 5_000, currentPrice: 150, observedAtMs: 1_300_000 },
      nowMs: 1_000_000 + 4 * 60_000,
    });
    expect(verdict.stale).toBe(true);
    if (!verdict.stale) throw new Error("expected stale");
    expect(verdict.code).toBe("preview_expired");
    expect(verdict.ageMs).toBe(4 * 60_000);
  });

  it("fails open without a preview anchor or a usable latest snapshot", () => {
    const noAnchor = expectFresh(
      evaluateProposalStaleness({
        previewSnapshot: null,
        latestSnapshot: { activeBinId: 5_000, currentPrice: 150, observedAtMs: 1_030_000 },
        nowMs: 1_030_000,
      }),
    );
    expect(noAnchor.note).toContain("No preview snapshot recorded");

    const noLatest = expectFresh(
      evaluateProposalStaleness({
        previewSnapshot,
        latestSnapshot: null,
        nowMs: 1_030_000,
      }),
    );
    expect(noLatest.note).toContain("No usable current pool snapshot");

    const notNewer = expectFresh(
      evaluateProposalStaleness({
        previewSnapshot,
        latestSnapshot: { activeBinId: 5_000, currentPrice: 150, observedAtMs: 999_000 },
        nowMs: 1_030_000,
      }),
    );
    expect(notNewer.note).toContain("not newer than the preview");

    const badPrice = expectFresh(
      evaluateProposalStaleness({
        previewSnapshot,
        latestSnapshot: { activeBinId: 5_000, currentPrice: 0, observedAtMs: 1_030_000 },
        nowMs: 1_030_000,
      }),
    );
    expect(badPrice.note).toContain("No usable current pool snapshot");
  });

  it("lets an explicit maxAgeMs of 0 disable expiry", () => {
    const verdict = expectFresh(
      evaluateProposalStaleness({
        previewSnapshot,
        latestSnapshot: { activeBinId: 5_000, currentPrice: 150, observedAtMs: 1_030_000 },
        nowMs: 1_000_000 + 100 * 60_000,
        maxAgeMs: 0,
      }),
    );
    expect(verdict.ageMs).toBe(100 * 60_000);
  });
});

describe("proposal preview metadata cleanup", () => {
  function runWithDb<A>(f: (db: DbApi) => Effect.Effect<A, Error>): Promise<A> {
    return Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* f(db);
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );
  }

  it("drops the anchor when the proposal is deleted or replaced", async () => {
    const keyA = proposalPreviewMetadataKey("anchor-a");
    const keyB = proposalPreviewMetadataKey("anchor-b");
    await runWithDb((db) =>
      Effect.gen(function* () {
        yield* db.insertProposal(makeProposal("anchor-a", "pool-a"), 50);
        yield* db.setMetadata(keyA, serializeProposalPreviewSnapshot(ANCHOR));
        expect(yield* db.getMetadata(keyA)).not.toBeNull();

        // A same-pool pending proposal replaces the old row and its anchor.
        yield* db.insertProposal(makeProposal("anchor-b", "pool-a"), 50);
        expect(yield* db.getMetadata(keyA)).toBeNull();

        yield* db.setMetadata(keyB, serializeProposalPreviewSnapshot(ANCHOR));
        yield* db.deleteProposal("anchor-b");
        expect(yield* db.getMetadata(keyB)).toBeNull();
        return true;
      }),
    );
  });
});

interface JourneyStep {
  readonly step: string;
  readonly exitCode: number;
  readonly envelope: CliEnvelope;
}

function expectPreviewOnly(
  env: Record<string, string>,
  proposalFile: string,
  journey: JourneyStep[],
): void {
  const preview = runCli(env, [
    "propose",
    "--file",
    proposalFile,
    "--preview",
    "--json",
    "--id",
    "e2e-preview-1",
  ]);
  journey.push({ step: "preview-json", ...preview });
  expect(preview.exitCode).toBe(0);
  expect(preview.envelope.ok).toBe(true);
  expect(preview.envelope.previewOnly).toBe(true);
  expect(preview.envelope.dryRun).toBe(true);
  expect(preview.envelope.preview).toMatchObject({
    action: "ENTER",
    poolSymbol: "SOL/USDC",
    mode: "paper",
    positionSizeUsd: 250,
    estimatedRentSol: 0.06,
    recommendedReserveSol: 0.1,
    estimatedTxFeeUsd: 0.001,
    estimatedSwapCostUsd: 1.25,
    effectiveStopLossPct: 0.4,
    trailingStopPct: 0.08,
    takeProfitPct: 0.12,
  });
  expect(preview.envelope.preview?.geometry).toMatchObject({
    lowerBinId: 4_990,
    upperBinId: 5_010,
    binCount: 21,
    binStep: 25,
    activeBinId: 5_000,
    depositMode: "two-sided",
    source: "derived-config",
  });
  expect(preview.envelope.preview?.geometry?.pctBelowSpot).toBeCloseTo(
    Math.pow(1.0025, -10) - 1,
    12,
  );
  expect(preview.envelope.preview?.previewSnapshot).toMatchObject({
    activeBinId: 5_000,
    currentPrice: 150,
  });

  expect(runCli(env, ["proposals"]).envelope.proposals).toEqual([]);

  const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-blood-fake-"));
  const subcommandLog = path.join(scriptDir, "subcommand.txt");
  const fakeBinary = path.join(scriptDir, "prism-blood-kernels");
  fs.writeFileSync(
    fakeBinary,
    `#!/bin/sh\nprintf '%s' "$1" > '${subcommandLog}'\ncat '${path.join(__dirname, "..", "native/blood/golden/proposals/frame-full.txt")}' > "$3"\n`,
  );
  fs.chmodSync(fakeBinary, 0o755);
  const human = runCliText({ ...env, PRISM_BLOOD_BIN: fakeBinary }, [
    "propose",
    "--file",
    proposalFile,
    "--preview",
    "--id",
    "e2e-preview-human",
  ]);
  expect(human.exitCode).toBe(0);
  expect(human.output).toContain("Proposal preview (dry run: nothing was enqueued)");
  expect(human.output).toContain("Quantized:");
  expect(fs.readFileSync(subcommandLog, "utf8")).toBe("proposals");
  fs.rmSync(scriptDir, { recursive: true, force: true });
  expect(runCli(env, ["proposals"]).envelope.proposals).toEqual([]);
}

function expectEnqueuedAnchor(
  env: Record<string, string>,
  proposalFile: string,
  journey: JourneyStep[],
): void {
  const proposed = runCli(env, ["propose", "--file", proposalFile, "--id", "e2e-preview-1"]);
  journey.push({ step: "propose", ...proposed });
  expect(proposed.exitCode).toBe(0);
  expect(proposed.envelope).toMatchObject({
    ok: true,
    proposalId: "e2e-preview-1",
    status: "enqueued",
    previewSnapshotPersisted: true,
  });
  expect(proposed.envelope.preview?.previewSnapshot).toMatchObject({
    activeBinId: 5_000,
    currentPrice: 150,
  });
}

function expectStaleApprovalRefusal(
  env: Record<string, string>,
  dbPath: string,
  now: number,
  journey: JourneyStep[],
): void {
  // Price jumps 12% after the preview: approval refuses.
  savePoolSnapshot(
    dbPath,
    poolSnapshot({
      poolAddress: POOL,
      timestamp: now + 1_000,
      currentPrice: 168,
      activeBinId: 5_005,
    }),
  );
  const refused = runCli(env, ["approve", "e2e-preview-1"]);
  journey.push({ step: "approve-stale", ...refused });
  expect(refused.exitCode).toBe(1);
  expect(refused.envelope.ok).toBe(false);
  expect(refused.envelope.code).toBe("price_moved_preview_again");
  expect(refused.envelope.error).toContain("150.00");
  expect(refused.envelope.error).toContain("168.00");
  expect(refused.envelope.details?.priceDriftPct).toBeCloseTo(0.12, 12);
  expect(refused.envelope.remediation).toContain("--force");
  expect(runCli(env, ["proposals", "--status", "pending"]).envelope.proposals?.[0]?.status).toBe(
    "pending",
  );

  // Invalid drift option fails closed before touching the row.
  const invalid = runCli(env, ["approve", "e2e-preview-1", "--max-drift-pct", "nope"]);
  journey.push({ step: "approve-invalid-drift", ...invalid });
  expect(invalid.exitCode).toBe(1);
  expect(invalid.envelope.code).toBe("invalid_max_drift_pct");

  // --force approves the previewed intent despite the move.
  const forced = runCli(env, ["approve", "e2e-preview-1", "--force"]);
  journey.push({ step: "approve-forced", ...forced });
  expect(forced.exitCode).toBe(0);
  expect(forced.envelope.ok).toBe(true);
  expect(forced.envelope.results?.[0]?.status).toBe("approved");
}

function expectWiderDriftAllowance(
  env: Record<string, string>,
  dbPath: string,
  isolatedHome: string,
  now: number,
  journey: JourneyStep[],
): void {
  savePoolSnapshot(
    dbPath,
    poolSnapshot({
      poolAddress: POOL_2,
      timestamp: now,
      currentPrice: 20,
      activeBinId: 7_000,
    }),
  );
  const secondFile = path.join(isolatedHome, "proposal2.json");
  fs.writeFileSync(secondFile, proposalJson(POOL_2));
  expect(runCli(env, ["propose", "--file", secondFile, "--id", "e2e-preview-2"]).exitCode).toBe(0);
  savePoolSnapshot(
    dbPath,
    poolSnapshot({
      poolAddress: POOL_2,
      timestamp: now + 2_000,
      currentPrice: 22.4,
      activeBinId: 7_004,
    }),
  );
  const widening = runCli(env, ["approve", "e2e-preview-2", "--max-drift-pct", "20"]);
  journey.push({ step: "approve-wider-drift", ...widening });
  expect(widening.exitCode).toBe(0);
  expect(widening.envelope.ok).toBe(true);
}

describe("prism propose/approve preview journey", () => {
  it("previews without enqueueing, then refuses a stale-price approval unless forced", () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-preview-"));
    fs.mkdirSync(path.join(isolatedHome, "install"), { recursive: true });
    const env = makeEnv(isolatedHome);
    const dbPath = env["SQLITE_DB_PATH"] ?? path.join(isolatedHome, "prism.db");
    const now = Date.now();
    savePoolSnapshot(
      dbPath,
      poolSnapshot({ poolAddress: POOL, timestamp: now, currentPrice: 150, activeBinId: 5_000 }),
    );
    const proposalFile = path.join(isolatedHome, "proposal.json");
    fs.writeFileSync(proposalFile, proposalJson(POOL));
    const journey: JourneyStep[] = [];

    expectPreviewOnly(env, proposalFile, journey);
    expectEnqueuedAnchor(env, proposalFile, journey);
    expectStaleApprovalRefusal(env, dbPath, now, journey);
    expectWiderDriftAllowance(env, dbPath, isolatedHome, now, journey);

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    const artifact = path.join(ARTIFACT_DIR, "proposal-preview-journey.json");
    fs.writeFileSync(artifact, JSON.stringify(journey, null, 2));
    expect(fs.existsSync(artifact)).toBe(true);
  }, 120_000);
});
