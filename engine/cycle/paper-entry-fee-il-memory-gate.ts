/**
 * Default-off, paper-only ENTRY veto from a pool's realized fee-vs-IL
 * history (PRIS-239 simulator, `docs/cohort-fee-il.md`).
 *
 * Both rules are opt-in config switches, off unless explicitly enabled, and
 * apply only while `paperTrading === true` — the live decision path never
 * consults them, and neither EXIT nor any risk/safety gate reads this module.
 *
 *   PAPER_ENTRY_FEE_IL_MEMORY_ENABLED    default false
 *   PAPER_ENTRY_FEE_IL_COVERAGE_ENABLED  default false
 *
 * The causal rule is the simulator's: only closes on the same pool that
 * closed strictly before this entry (and in valid order) are read, and an
 * unknown pool, entry time or fee claim fails open. A prior close trips the
 * memory rule when it claimed fees and still lost more to the non-fee leg
 * than those fees returned; the coverage rule trips when the pool's prior
 * decomposed closes together captured less in fees than the non-fee leg lost.
 * When both flags are armed and both rules trip, the memory rule is reported.
 *
 * Evidence of record (`docs/cohort-fee-il.md`, `reports/PRIS-239.md`): the
 * operator's month-to-date ledger carried fees $36.45 against liquidity PnL
 * −$36.94 (coverage 0.99), and the scorecard's `vetoSimulation.rules` reports
 * these two rules' causal counterfactual on whatever ledger it is run on.
 */
import { evaluatePoolFeeIlHistoryVeto } from "../cohort-fee-il.js";
import type { CohortFeeIlRow, PoolFeeIlVetoRule } from "../cohort-fee-il.js";

interface PaperEntryFeeIlMemoryGateInput {
  readonly paperTrading: boolean;
  readonly poolAddress: string | null | undefined;
  readonly entryOpenedAt: number | null | undefined;
  /** The complete closed ledger; the shared verdict applies the causal filter. */
  readonly history: ReadonlyArray<CohortFeeIlRow>;
  readonly memoryEnabled: boolean;
  readonly coverageEnabled: boolean;
}

type PaperEntryFeeIlMemoryGateVerdict =
  | { readonly blocked: false }
  | { readonly blocked: true; readonly rule: PoolFeeIlVetoRule; readonly reason: string };

export function evaluatePaperEntryFeeIlMemoryGate(
  input: PaperEntryFeeIlMemoryGateInput,
): PaperEntryFeeIlMemoryGateVerdict {
  if (input.paperTrading !== true) return { blocked: false };
  const veto = evaluatePoolFeeIlHistoryVeto({
    poolAddress: input.poolAddress,
    entryOpenedAt: input.entryOpenedAt,
    allClosedHistory: input.history,
    memoryEnabled: input.memoryEnabled,
    coverageEnabled: input.coverageEnabled,
  });
  if (veto === null) return { blocked: false };
  const fees = veto.claimedFeesUsd.toFixed(2);
  const loss = Math.abs(veto.liquidityPnlUsd).toFixed(2);
  if (veto.rule === "pool-fee-il-memory") {
    const prior =
      veto.offendingPositionId === null ? "" : ` prior close ${veto.offendingPositionId}`;
    return {
      blocked: true,
      rule: veto.rule,
      reason: `[paper-fee-il-memory]${prior} claimed $${fees} in fees while the non-fee leg lost $${loss} — entry skipped`,
    };
  }
  return {
    blocked: true,
    rule: veto.rule,
    reason: `[paper-fee-il-coverage] ${veto.decomposedCloses} prior close(s) claimed $${fees} in fees against a $${loss} non-fee loss — entry skipped`,
  };
}
