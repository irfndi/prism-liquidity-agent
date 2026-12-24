/**
 * TLA-ts model for the cycle-budget skip predicate (engine/scan-set.ts
 * `shouldSkipNewPoolForCycleBudget`; AGENTS.md "Active set").
 *
 * Rules under test: a held pool is never skipped; a disabled/non-positive
 * budget never skips; otherwise a new pool is skipped iff the cycle has
 * already consumed the budget.
 */
import { shouldSkipNewPoolForCycleBudget } from "../../engine/scan-set.js";

let mode = "init";
let budgetMs = 0;
let startedAtMs = 0;
let nowMs = 0;
let isHeldPool = false;
let skipped = false;

export const budgetSkip = (
  budget: 0 | 100 | 500,
  started: 0 | 100 | 200,
  now: 0 | 50 | 100 | 300,
  held: boolean,
) => {
  budgetMs = budget;
  startedAtMs = started;
  nowMs = now;
  isHeldPool = held;
  skipped = shouldSkipNewPoolForCycleBudget({
    budgetMs: budget,
    cycleStartedAtMs: started,
    nowMs: now,
    isHeldPool: held,
  });
  mode = "budget";
};

/** Held pools are never skipped by the cycle budget. */
export const heldNeverSkipped = () => mode !== "budget" || !isHeldPool || !skipped;

/** A disabled/non-positive budget never skips. */
export const disabledBudgetNeverSkips = () => mode !== "budget" || budgetMs > 0 || !skipped;

/** Otherwise the budget skip fires iff the budget has been consumed. */
export const skipIffBudgetConsumed = () =>
  mode !== "budget" || skipped === (budgetMs > 0 && !isHeldPool && nowMs - startedAtMs >= budgetMs);
