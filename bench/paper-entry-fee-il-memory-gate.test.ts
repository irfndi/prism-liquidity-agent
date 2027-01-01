/**
 * Default-off, paper-only pool fee-vs-IL memory ENTRY veto. Live is never
 * gated, history is causal (strictly earlier closes on the same pool only),
 * and unknown inputs fail open.
 */
import { describe, expect, it } from "vitest";
import { evaluatePaperEntryFeeIlMemoryGate } from "../engine/cycle/paper-entry-fee-il-memory-gate.js";
import type { CohortFeeIlRow } from "../engine/cohort-fee-il.js";

const ENTRY_AT = 2_000;
const POOL = "POOL-A";

const close = (overrides: Partial<CohortFeeIlRow> = {}): CohortFeeIlRow => ({
  positionId: "pos-1",
  poolAddress: POOL,
  openedAt: 1_000,
  closedAt: 1_500,
  realizedPnlUsd: -2,
  cumulativeFeesClaimedUsd: 1,
  ...overrides,
});

interface GateInput {
  readonly paperTrading: boolean;
  readonly poolAddress: string | null;
  readonly entryOpenedAt: number | null;
  readonly history: ReadonlyArray<CohortFeeIlRow>;
  readonly memoryEnabled: boolean;
  readonly coverageEnabled: boolean;
}

const input = (overrides: Partial<GateInput> = {}): GateInput => ({
  paperTrading: true,
  poolAddress: POOL,
  entryOpenedAt: ENTRY_AT,
  history: [close()],
  memoryEnabled: false,
  coverageEnabled: false,
  ...overrides,
});

describe("paper entry fee-vs-IL memory gate", () => {
  it("defaults to off", () => {
    expect(evaluatePaperEntryFeeIlMemoryGate(input())).toEqual({ blocked: false });
  });

  it("never blocks the live path even when enabled", () => {
    expect(
      evaluatePaperEntryFeeIlMemoryGate(
        input({ paperTrading: false, memoryEnabled: true, coverageEnabled: true }),
      ),
    ).toEqual({ blocked: false });
  });

  it("memory rule blocks when a prior close claimed fees and lost more to the non-fee leg", () => {
    const verdict = evaluatePaperEntryFeeIlMemoryGate(input({ memoryEnabled: true }));
    expect(verdict.blocked).toBe(true);
    expect(verdict.blocked && verdict.rule).toBe("pool-fee-il-memory");
    expect(verdict.blocked && verdict.reason).toContain("[paper-fee-il-memory]");
    expect(verdict.blocked && verdict.reason).toContain("pos-1");
  });

  it("memory rule allows a prior close whose fees covered the non-fee loss", () => {
    expect(
      evaluatePaperEntryFeeIlMemoryGate(
        input({
          memoryEnabled: true,
          history: [close({ cumulativeFeesClaimedUsd: 4, realizedPnlUsd: 0 })],
        }),
      ),
    ).toEqual({ blocked: false });
  });

  it("ignores closes that did not close strictly before this entry", () => {
    for (const closedAt of [ENTRY_AT, ENTRY_AT + 1]) {
      expect(
        evaluatePaperEntryFeeIlMemoryGate(
          input({ memoryEnabled: true, coverageEnabled: true, history: [close({ closedAt })] }),
        ),
      ).toEqual({ blocked: false });
    }
  });

  it("ignores a close ordered before its own open time", () => {
    expect(
      evaluatePaperEntryFeeIlMemoryGate(
        input({
          memoryEnabled: true,
          coverageEnabled: true,
          history: [close({ openedAt: 1_600, closedAt: 1_500 })],
        }),
      ),
    ).toEqual({ blocked: false });
  });

  it("fails open on unknown pool, entry time, close time or fee claim", () => {
    const unknownCases: ReadonlyArray<Partial<GateInput>> = [
      { poolAddress: null },
      { poolAddress: "  " },
      { entryOpenedAt: null },
      { entryOpenedAt: Number.NaN },
      { history: [close({ poolAddress: null })] },
      { history: [close({ closedAt: null })] },
      { history: [close({ cumulativeFeesClaimedUsd: null })] },
      { history: [close({ realizedPnlUsd: null })] },
    ];
    for (const overrides of unknownCases) {
      expect(
        evaluatePaperEntryFeeIlMemoryGate(
          input({ memoryEnabled: true, coverageEnabled: true, ...overrides }),
        ),
      ).toEqual({ blocked: false });
    }
  });

  it("ignores dominant closes on another pool", () => {
    expect(
      evaluatePaperEntryFeeIlMemoryGate(
        input({
          memoryEnabled: true,
          coverageEnabled: true,
          history: [close({ poolAddress: "POOL-B" })],
        }),
      ),
    ).toEqual({ blocked: false });
  });

  it("coverage rule aggregates the pool's decomposed closes", () => {
    const history = [
      close({ positionId: "a", cumulativeFeesClaimedUsd: 1, realizedPnlUsd: -3 }),
      close({ positionId: "b", cumulativeFeesClaimedUsd: 1, realizedPnlUsd: 0 }),
    ];
    const verdict = evaluatePaperEntryFeeIlMemoryGate(input({ coverageEnabled: true, history }));
    expect(verdict.blocked).toBe(true);
    expect(verdict.blocked && verdict.rule).toBe("pool-fee-il-coverage");
    expect(verdict.blocked && verdict.reason).toContain("[paper-fee-il-coverage]");
  });

  it("coverage rule allows when aggregate fees covered the aggregate non-fee loss", () => {
    const history = [
      close({ positionId: "a", cumulativeFeesClaimedUsd: 5, realizedPnlUsd: 1 }),
      close({ positionId: "b", cumulativeFeesClaimedUsd: 3, realizedPnlUsd: 2 }),
    ];
    expect(evaluatePaperEntryFeeIlMemoryGate(input({ coverageEnabled: true, history }))).toEqual({
      blocked: false,
    });
  });

  it("coverage rule ignores incomplete rows and fails open with none decomposed", () => {
    expect(
      evaluatePaperEntryFeeIlMemoryGate(
        input({
          coverageEnabled: true,
          history: [close({ positionId: "a", cumulativeFeesClaimedUsd: null })],
        }),
      ),
    ).toEqual({ blocked: false });
  });
});
