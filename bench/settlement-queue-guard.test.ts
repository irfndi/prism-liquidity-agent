/**
 * Settlement-queue admission guard (`isSkippableSettlementJob`).
 *
 * Every settlement row is a token balance that has been withdrawn and not yet
 * converted. The queue decides, per row and per sweep, whether the worker may
 * skip it — and both answers are dangerous when wrong:
 *
 *   - skipping a row that still needs work strands proceeds (the group never
 *     finalizes and the ledger stays wrong);
 *   - NOT skipping a terminal/confirmed row re-quotes and re-sells a position
 *     that is already converted, which double-counts proceeds and can sell a
 *     balance the wallet no longer holds.
 *
 * The `chunkRemainderAtomic` case is the subtlest: a chunked sale that could
 * not persist its remainder must stay unskippable until the remainder job is
 * durably queued, otherwise the group finalizes partial proceeds and the rest
 * becomes an unattributed orphan.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { isSkippableSettlementJob } from "../engine/autonomous/settlement-retry.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { settlementJobSet } from "./fixtures/synthetic-universe.js";

const NUM_RUNS = 200;
const NOW = 1_700_000_000_000;

function jobSet(): ReadonlyArray<SettlementJobRecord> {
  return settlementJobSet({ nowMs: NOW });
}

const STATUSES: ReadonlyArray<SettlementJobRecord["status"]> = [
  "pending",
  "prepared",
  "submitted",
  "confirmed",
  "retryable",
  "terminal",
];
const statusArb = fc.constantFrom(...STATUSES);

describe("property: authoritative states gate the sweep", () => {
  it("a terminal row is always skippable, whatever else it carries", async () => {
    await fc.assert(
      fc.property(
        fc.option(fc.integer({ min: -1e10, max: 1e10 }), { nil: null }),
        fc.option(fc.stringMatching(/^[0-9]{1,9}$/), { nil: null }),
        (nextRetryAt, remainder) => {
          const [template] = jobSet();
          const job: SettlementJobRecord = {
            ...template!,
            id: "terminal-row",
            status: "terminal",
            nextRetryAt,
            chunkRemainderAtomic: remainder,
          };
          // Re-selling a terminal row double-counts the proceeds and can sell a
          // balance the wallet no longer holds.
          expect(isSkippableSettlementJob(job, NOW)).toBe(true);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("honours the retry backoff boundary exactly", async () => {
    await fc.assert(
      fc.property(
        statusArb.filter((status) => status !== "terminal"),
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        (status, delta) => {
          const [template] = jobSet();
          const nextRetryAt = NOW + delta;
          const job: SettlementJobRecord = {
            ...template!,
            id: "backoff-row",
            status,
            nextRetryAt,
            confirmedOutputAtomic: null,
            outputUsd: null,
            executionCostUsd: null,
            chunkRemainderAtomic: null,
          };
          // A row whose retry window has not opened must wait; a row AT or past
          // its window must never be skipped on the backoff rule alone (only
          // an authoritative state may skip it).
          if (delta > 0) expect(isSkippableSettlementJob(job, NOW)).toBe(true);
          else expect(isSkippableSettlementJob(job, NOW)).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: a chunked sale never finalizes before its remainder is queued", () => {
  it("keeps every confirmed row with a remainder marker unskippable", async () => {
    await fc.assert(
      fc.property(
        fc.stringMatching(/^[1-9][0-9]{0,8}$/),
        fc.option(fc.stringMatching(/^[1-9][0-9]{0,8}$/), { nil: null }),
        fc.boolean(),
        (remainder, output, priced) => {
          const [template] = jobSet();
          const job: SettlementJobRecord = {
            ...template!,
            id: "chunked-row",
            status: "confirmed",
            nextRetryAt: null,
            chunkRemainderAtomic: remainder,
            confirmedOutputAtomic: output,
            outputUsd: priced ? 1.25 : null,
            executionCostUsd: priced ? 0.01 : null,
          };
          // The only way to a "confirmed and fully recorded" skip is with no
          // remainder outstanding. Finalizing a partial chunk loses the rest.
          expect(isSkippableSettlementJob(job, NOW)).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("skips a confirmed row only once all three recorded fields are present", async () => {
    await fc.assert(
      fc.property(
        fc.option(fc.stringMatching(/^[1-9][0-9]{0,8}$/), { nil: null }),
        fc.option(fc.double({ min: 0, max: 1e6, noNaN: true }), { nil: null }),
        (output, usd) => {
          const [template] = jobSet();
          const job: SettlementJobRecord = {
            ...template!,
            id: "recorded-row",
            status: "confirmed",
            nextRetryAt: null,
            chunkRemainderAtomic: null,
            confirmedOutputAtomic: output,
            outputUsd: usd,
            executionCostUsd: usd === null ? null : 0.01,
          };
          const complete = output !== null && usd !== null;
          // A partially recorded confirmed row must be re-examined: skipping it
          // freezes `realized_pnl_usd` at a null the audit then reports as drift.
          expect(isSkippableSettlementJob(job, NOW)).toBe(complete);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("the fixture set covers every queue state the sweep must handle", () => {
  it("skips the terminal and future-retry rows and processes the due ones", () => {
    const jobs = jobSet();
    const skippable = jobs.filter((job) => isSkippableSettlementJob(job, NOW));
    const ids = skippable.map((job) => job.id).sort();
    // job-retrying has nextRetryAt in the PAST (due), job-confirmed is fully
    // recorded (skip), job-failed is terminal (skip), job-chunked still owes a
    // remainder (process), job-queued has never run (process).
    expect(ids).toEqual(["job-confirmed", "job-failed"]);
    expect(jobs.filter((job) => !isSkippableSettlementJob(job, NOW)).map((job) => job.id)).toEqual([
      "job-queued",
      "job-retrying",
      "job-chunked",
    ]);
  });
});
