/**
 * `prism scan-diag` harness-contract tests.
 *
 * The command answers one operator question — "which filter is closing the
 * door on my scan set" — immediately after a config change, instead of waiting
 * up to 30 minutes for the next universe refresh. It has no test at all today.
 *
 * Two things are asserted here, both of which have failed in this repo's
 * history for other CLI commands:
 *
 *   1. stdout discipline. `--json` must carry exactly one JSON document, so the
 *      adapter/logger lines emitted during universe discovery are diverted to
 *      stderr for the duration of the load. A leaked line makes the output
 *      unparseable for the harness reading it; a hijacked `console` that is
 *      never restored corrupts every later write in the same process.
 *   2. the composition itself: the diagnostic must reuse the production gate
 *      verbatim (no second admission rule) and account for every universe row —
 *      admitted + rejected == universe — because the printed histogram IS the
 *      answer the operator acts on.
 *
 * The live fetch is not exercised here (it would need the Meteora API); the
 * pieces it feeds are driven directly from the synthetic universe fixture.
 */
import { describe, expect, it } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import { withConsoleOnStderr } from "../cli/scan-diag.js";
import { resolveMarketScanConfig, summarizeRejections } from "../engine/market-gate.js";
import {
  computePoolScore,
  poolScoreInputFromDiscoveredPool,
  triagePoolCandidates,
} from "../engine/pool-score.js";
import { defaultAppConfig } from "./helpers.js";
import { syntheticUniverse, marketGateConfig } from "./fixtures/synthetic-universe.js";

describe("withConsoleOnStderr keeps --json stdout pure", () => {
  it("diverts console.log/info/warn/debug to stderr and restores all four", async () => {
    const original = {
      log: console.log,
      info: console.info,
      warn: console.warn,
      debug: console.debug,
    };
    const written: string[] = [];
    await withConsoleOnStderr(async () => {
      // The load phase logs through all four channels; a single leaked line
      // before the JSON document makes `prism scan-diag --json | jq` fail.
      expect(console.log).not.toBe(original.log);
      expect(console.info).not.toBe(original.info);
      expect(console.warn).not.toBe(original.warn);
      expect(console.debug).not.toBe(original.debug);
      written.push("load-ran");
    });
    expect(written).toEqual(["load-ran"]);
    // Restoration is the bug that outlives the command: a process that keeps
    // console.log hijacked writes every later status line to stderr.
    expect(console.log).toBe(original.log);
    expect(console.info).toBe(original.info);
    expect(console.warn).toBe(original.warn);
    expect(console.debug).toBe(original.debug);
  });

  it("restores console even when the wrapped loader throws", async () => {
    const originalLog = console.log;
    await expect(
      withConsoleOnStderr(async () => {
        throw new Error("universe fetch exploded");
      }),
    ).rejects.toThrow("universe fetch exploded");
    // A thrown diag must not leave the CLI unable to print its error.
    expect(console.log).toBe(originalLog);
  });
});

describe("scan-diag composition over the synthetic universe", () => {
  it("accounts for every universe row and buckets each rejection", () => {
    const universe = syntheticUniverse();
    const gateConfig = resolveMarketScanConfig(defaultAppConfig());
    const { ranked, rejected } = gateAndRankMarketPoolsOracle(universe, gateConfig);

    // The diagnostic prints `universe`, `admitted` and `rejected` side by side;
    // if any row is dropped by a code path that returns early, the operator
    // sees a universe that does not add up and cannot trust the histogram.
    expect(ranked.length + rejected.length).toBe(universe.length);
    expect(rejected.length).toBeGreaterThan(0);

    const histogram = summarizeRejections(rejected);
    const counted = histogram.reduce((sum, bucket) => sum + bucket.count, 0);
    expect(counted).toBe(rejected.length);
    // The head of the histogram is the answer; it must be the largest bucket.
    const counts = histogram.map((bucket) => bucket.count);
    expect([...counts].sort((a, b) => b - a)).toEqual(counts);
    for (const bucket of histogram) {
      expect(bucket.category).not.toBe("");
      expect(bucket.example).not.toBe("");
    }
  });

  it("falls back to the production gate config when the app config carries none", () => {
    // `scan-diag` must not invent its own thresholds — it reuses
    // resolveMarketScanConfig so a config change is diagnosable before the next
    // refresh. A hand-rolled default here would show an operator a gate the
    // engine does not run.
    const resolved = resolveMarketScanConfig(defaultAppConfig());
    const universe = syntheticUniverse();
    const viaResolved = gateAndRankMarketPoolsOracle(universe, resolved).ranked.map(
      (entry) => entry.pool.address,
    );
    const explicit = marketGateConfig({
      minTvlUsd: resolved.minTvlUsd,
      minFeeApr: resolved.minFeeApr,
      minVolumeTurnover: resolved.minVolumeTurnover,
      maxVolumeTurnover: resolved.maxVolumeTurnover,
      minHolders: resolved.minHolders,
      minPoolAgeHours: resolved.minPoolAgeHours,
      minBinStep: resolved.minBinStep,
      maxBinStep: resolved.maxBinStep,
    });
    // Same config expressed twice must produce the same admitted set, or the
    // gate reads a field this fixture does not (and the diagnostic drifts).
    const viaExplicit = gateAndRankMarketPoolsOracle(universe, explicit).ranked.map(
      (entry) => entry.pool.address,
    );
    expect(viaExplicit).toEqual(viaResolved);
  });

  it("scores every admitted pool and never defers a held pool to exploration", async () => {
    const universe = syntheticUniverse();
    const { ranked } = gateAndRankMarketPoolsOracle(
      universe,
      resolveMarketScanConfig(defaultAppConfig()),
    );
    expect(ranked.length).toBeGreaterThan(0);

    const scores = new Map(
      await Promise.all(
        ranked.map(
          async (entry) =>
            [
              entry.pool.address,
              await computePoolScore(poolScoreInputFromDiscoveredPool(entry.pool)),
            ] as const,
        ),
      ),
    );
    for (const [address, score] of scores) {
      // A NaN score would sort arbitrarily in the triage ordering and put a
      // garbage row in the TOP_K slots the operator is about to act on.
      expect(Number.isFinite(score.score)).toBe(true);
      expect(address.length).toBeGreaterThan(0);
    }

    const held = ranked[ranked.length - 1]!.pool.address;
    const triage = triagePoolCandidates(
      [...scores.entries()].map(([poolAddress, score]) => ({ poolAddress, score: score.score })),
      { heldPoolAddresses: [held], limit: 1 },
    );
    // Held pools are never deferred: a diagnostic that hides the position the
    // engine is actually in cannot explain what the scan set is doing.
    expect(triage.selected.map((entry) => entry.poolAddress)).toContain(held);
    expect(triage.deferred.map((entry) => entry.poolAddress)).not.toContain(held);
    expect(triage.heldCount).toBe(1);
  });
});
