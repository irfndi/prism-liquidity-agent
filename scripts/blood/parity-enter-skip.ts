// Parity family: capacity-style ENTER skip ladder decision assembly
// (orchestrator-v1 slice S4e).
//
// Oracle: `engine/blood-enter-skip.ts` (`evaluateEnterSkipOracle`), the integer
// mirror of the capacity-style ENTER skip ladder (`runEnterQualityGates` in
// `engine/cycle/live-enter-quality-gates.ts`). Fixtures come from
// `scripts/blood/gen-enter-skip-fixtures.ts`; the Blood assembly lives in
// `native/blood/enter_skip_kernels.blood`. Extracted from parity.ts to keep
// that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  ENTER_SKIP_GATES,
  evaluateEnterSkipOracle,
  type EnterSkipGates,
} from "../../engine/blood-enter-skip.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const enterSkipGateSchema = z.enum(ENTER_SKIP_GATES);

const enterSkipInputSchema = z.object({
  sol_bid_band: z.boolean(),
  sibling_route: z.boolean(),
  dynamic_fee: z.boolean(),
  paper_quality: z.boolean(),
  paper_fee_il_memory: z.boolean(),
  bin_crowding: z.boolean(),
});

const enterSkipExpectedSchema = z.object({
  winner: enterSkipGateSchema.nullable(),
  action: z.enum(["SKIP", "PROCEED"]),
  fired: z.array(enterSkipGateSchema),
});

const enterSkipCaseSchema = z.object({
  name: z.string(),
  input: enterSkipInputSchema,
  expected: enterSkipExpectedSchema,
});

const enterSkipFixtureSchema = z.object({
  cases: z.array(enterSkipCaseSchema).min(1),
});

const enterSkipRowSchema = z.object({
  name: z.string(),
  winner: enterSkipGateSchema.nullable(),
  action: z.enum(["SKIP", "PROCEED"]),
  fired: z.array(z.string()),
});

type EnterSkipCase = z.infer<typeof enterSkipCaseSchema>;

function toOracleInput(c: EnterSkipCase): EnterSkipGates {
  return {
    "sol-bid-band": c.input.sol_bid_band,
    "sibling-route": c.input.sibling_route,
    "dynamic-fee": c.input.dynamic_fee,
    "paper-quality": c.input.paper_quality,
    "paper-fee-il-memory": c.input.paper_fee_il_memory,
    "bin-crowding": c.input.bin_crowding,
  };
}

export const enterSkip = {
  id: "enter-skip",
  fixture: "fixtures/enter-skip-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = enterSkipFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`enter-skip fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateEnterSkipOracle(toOracleInput(c));
      if (want.winner !== c.expected.winner) {
        stale.push(
          `${c.name}.winner: TS now ${String(want.winner)}, fixture ${String(c.expected.winner)}`,
        );
      }
      if (want.action !== c.expected.action) {
        stale.push(`${c.name}.action: TS now ${want.action}, fixture ${c.expected.action}`);
      }
      if (want.fired.join(",") !== c.expected.fired.join(",")) {
        stale.push(
          `${c.name}.fired: TS now [${want.fired.join(",")}], fixture [${c.expected.fired.join(",")}]`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = enterSkipFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(enterSkipRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`enter-skip blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateEnterSkipOracle(toOracleInput(c));
      const diffs: Diff[] = [];
      if (got.winner !== want.winner) {
        diffs.push(`${c.name}.winner: blood ${String(got.winner)} ts ${String(want.winner)}`);
      }
      if (got.action !== want.action) {
        diffs.push(`${c.name}.action: blood ${got.action} ts ${want.action}`);
      }
      if (got.fired.join(",") !== want.fired.join(",")) {
        diffs.push(`${c.name}.fired: blood [${got.fired.join(",")}] ts [${want.fired.join(",")}]`);
      }
      return diffs;
    });
  },
};
