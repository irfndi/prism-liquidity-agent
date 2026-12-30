/**
 * The sizing bounds the runtime hands to every ENTER lane must not contradict
 * each other on a small book.
 *
 * Measured (HOME-363, paper, tree be4a7d1): a $127 book with the shipped
 * `MAX_ENTRY_SIZE_PCT=0.05` produced a $6.35 ticket — below the $10 dust floor —
 * so every ENTER was refused at [entry-size]; with `CAPITAL_POLICY_ENABLED=true`
 * the arm recorded 30 refusals and 0 entries over 22 minutes while its own audit
 * row advertised a `$43.72` ticket. Cause: the derived ticket was applied only as
 * a `min()` ceiling and the global percentage cap re-shrank the finalized size,
 * so the policy could only ever shrink a trade and never size one.
 *
 * This pins the runtime wiring itself — the helpers `live-entry-lanes.ts`,
 * `live-decision-risk.ts` all read:
 *   - `maxEntrySizeUsdFor` returns the derived ticket while the policy is live,
 *   - `percentageEntryCeilingPctFor` yields to the policy (undefined) instead of
 *     re-imposing `MAX_ENTRY_SIZE_PCT` on the finalized decision,
 *   - both fall back to the static values with the policy off.
 */
import { describe, expect, it } from "vitest";
import { createStartupHelpers } from "../engine/cycle/startup-and-hydration.js";
import type { AppConfig } from "../engine/config-service.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";

/** The smallest config surface `createStartupHelpers` reads at construction time. */
function stubRuntime(config: Partial<AppConfig>): LiveProgramRuntime {
  // SAFETY: `createStartupHelpers` only returns closures over the runtime and
  // reads `config` fields lazily inside them, so a partial config plus the two
  // ledger fields the closures close over is the whole construction surface.
  const stubbed = {
    config: {
      paperTrading: true,
      paperPortfolioUsd: 127,
      entrySizeFloorUsd: 10,
      minEntrySizeUsd: 0,
      minEntrySizePct: 0,
      maxEntrySizeUsd: 10_000,
      maxEntrySizePct: 0.05,
      maxOpenPositions: 3,
      // 0.045 SOL rent + 0.05 SOL entry-tx buffer + 0.05 SOL wrap, at $58.65.
      paperRentLockLamports: 45_000_000,
      solWrapBufferLamports: 50_000_000,
      solPriceUsd: 58.65,
      capitalPrepSlippagePct: 0.005,
      capitalOverheadMultiple: 2,
      ...config,
    },
    trackedPositions: new Map(),
    paperCashUsd: 127,
    paperRentLockedUsd: 0,
    entrySolPriceUsd: 0,
    liveCycleSolPriceUsd: 58.65,
  };
  // SAFETY: the factory only returns closures over this object and reads
  // `config` lazily inside them, so the partial above is the whole surface.
  return stubbed as LiveProgramRuntime;
}

describe("runtime entry bounds — a live policy owns the ticket", () => {
  it("sizes off the derived ticket instead of 5% of a $127 book", async () => {
    const rt = stubRuntime({
      capitalPolicyEnabled: true,
      capitalPerPositionPct: 0.05,
      capitalDeployedPct: 0.8,
    });
    Object.assign(rt, createStartupHelpers(rt));
    // fixed overhead 0.145 SOL x $58.65 = $8.50; floor = 8.50 x 2 / 0.995.
    expect(await rt.maxEntrySizeUsdFor(127)).toBeCloseTo(17.09, 2);
    expect(rt.minEntrySizeUsdFor(127)).toBeCloseTo(17.09, 2);
    // The floor and the ceiling now agree, so the book can deploy one ticket.
    expect(await rt.maxEntrySizeUsdFor(127)).toBeGreaterThanOrEqual(rt.minEntrySizeUsdFor(127));
  });

  it("drops the global percentage ceiling while the policy is derived", () => {
    const rt = stubRuntime({
      capitalPolicyEnabled: true,
      capitalPerPositionPct: 0.05,
      capitalDeployedPct: 0.8,
    });
    Object.assign(rt, createStartupHelpers(rt));
    // The finalized-decision clamp reads this; 5% of $127 ($6.35) would undo the
    // ticket the sizing path just produced.
    expect(rt.percentageEntryCeilingPctFor(127)).toBeUndefined();
  });

  it("keeps the percentage ceiling and the static bounds with the policy off", async () => {
    const rt = stubRuntime({ capitalPolicyEnabled: false });
    Object.assign(rt, createStartupHelpers(rt));
    expect(await rt.maxEntrySizeUsdFor(127)).toBeCloseTo(6.35, 2);
    expect(rt.percentageEntryCeilingPctFor(127)).toBe(0.05);
  });
});
