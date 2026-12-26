import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { AppConfig } from "../engine/config-service.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { runLiveProgramLifecycle } from "../engine/cycle/program-lifecycle.js";
import { EntryPrepService } from "../engine/services.js";
import { asOwner, defaultAppConfig } from "./helpers.js";

interface LifecycleForkObservation {
  readonly raydium: boolean;
  readonly orca: boolean;
  readonly dlmmPro: boolean;
  readonly scans: number;
}

async function observeLifecycleForks(
  overrides: Partial<AppConfig>,
): Promise<LifecycleForkObservation> {
  const observed = { raydium: false, orca: false, dlmmPro: false, scans: 0 };
  let runtime!: LiveProgramRuntime;
  // Partial runtime double: runLiveProgramLifecycle only touches the fields
  // stubbed below (config, db.getMetadata, memory.initialize, the three
  // schedule callbacks, runScanCycle, shuttingDown, the tx-history stamp and
  // the three paper-refresh fibers) during the forked initial cycle.
  runtime = asOwner<LiveProgramRuntime>({
    config: defaultAppConfig(overrides),
    db: { getMetadata: () => Effect.succeed(null) },
    memory: { initialize: () => Effect.void },
    scheduleRaydiumPaperRefresh: () => Effect.void,
    scheduleOrcaPaperRefresh: () => Effect.void,
    scheduleDlmmProPaperRefresh: () => Effect.void,
    runScanCycle: () =>
      Effect.sync(() => {
        observed.scans += 1;
        observed.raydium = runtime.raydiumPaperRefreshFiber !== null;
        observed.orca = runtime.orcaPaperRefreshFiber !== null;
        observed.dlmmPro = runtime.dlmmProPaperRefreshFiber !== null;
        runtime.shuttingDown = true;
      }),
    shuttingDown: false,
    lastTxHistorySweepAtMs: 0,
    raydiumPaperRefreshFiber: null,
    orcaPaperRefreshFiber: null,
    dlmmProPaperRefreshFiber: null,
  });
  await Effect.runPromise(
    Effect.provideService(runLiveProgramLifecycle(runtime), EntryPrepService, {
      prepareEntryTokens: () => Effect.succeed(undefined),
    }),
  );
  const fibers = [
    runtime.raydiumPaperRefreshFiber,
    runtime.orcaPaperRefreshFiber,
    runtime.dlmmProPaperRefreshFiber,
  ].filter((fiber): fiber is Fiber.Fiber<void, never> => fiber !== null);
  await Effect.runPromise(
    Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber), { discard: true }),
  );
  return observed;
}

describe("lifecycle-owned venue paper refresh loops", () => {
  it("forks only the enabled Raydium/Orca/DLMM Pro lanes when paper trading is on", async () => {
    expect(await observeLifecycleForks({})).toEqual({
      raydium: false,
      orca: false,
      dlmmPro: false,
      scans: 1,
    });
    expect(
      await observeLifecycleForks({
        raydiumPaperEnabled: true,
        paperTrading: true,
      }),
    ).toEqual({ raydium: true, orca: false, dlmmPro: false, scans: 1 });
    expect(
      await observeLifecycleForks({
        orcaPaperEnabled: true,
        paperTrading: true,
      }),
    ).toEqual({ raydium: false, orca: true, dlmmPro: false, scans: 1 });
    expect(
      await observeLifecycleForks({
        dlmmProPaperEnabled: true,
        paperTrading: true,
      }),
    ).toEqual({ raydium: false, orca: false, dlmmPro: true, scans: 1 });
  });

  it("never forks a paper loop when PAPER_TRADING=false even if a lane flag is on", async () => {
    const observed = await observeLifecycleForks({
      paperTrading: false,
      raydiumPaperEnabled: true,
      orcaPaperEnabled: true,
      dlmmProPaperEnabled: true,
    });
    expect(observed).toEqual({ raydium: false, orca: false, dlmmPro: false, scans: 1 });
  });
});
