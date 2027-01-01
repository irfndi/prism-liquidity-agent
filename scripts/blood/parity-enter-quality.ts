// Parity family: enter-quality decision assembly (orchestrator-v1 slice S4d).
//
// Oracle: `engine/blood-enter-quality.ts` (`evaluateEnterQualityOracle`), the
// integer mirror of the shared ENTER quality gate ladder
// (`checkEnterQualityGates` in `engine/cycle/live-entry-gates.ts`). Fixtures
// come from `scripts/blood/gen-enter-quality-fixtures.ts`; the Blood assembly
// lives in `native/blood/enter_quality_kernels.blood`. Extracted from parity.ts
// to keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  ENTER_QUALITY_GATES,
  evaluateEnterQualityOracle,
  type EnterQualityGates,
} from "../../engine/blood-enter-quality.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const enterQualityGateSchema = z.enum(ENTER_QUALITY_GATES);

const enterQualityInputSchema = z.object({
  runner_drift: z.boolean(),
  regime: z.boolean(),
  ta: z.boolean(),
  drift: z.boolean(),
  falling_knife: z.boolean(),
  overextension: z.boolean(),
  fee_il: z.boolean(),
  fee_volatility: z.boolean(),
  lvr: z.boolean(),
});

const enterQualityExpectedSchema = z.object({
  winner: enterQualityGateSchema.nullable(),
  action: z.enum(["REJECT", "PASS"]),
  fired: z.array(enterQualityGateSchema),
});

const enterQualityCaseSchema = z.object({
  name: z.string(),
  input: enterQualityInputSchema,
  expected: enterQualityExpectedSchema,
});

const enterQualityFixtureSchema = z.object({
  cases: z.array(enterQualityCaseSchema).min(1),
});

const enterQualityRowSchema = z.object({
  name: z.string(),
  winner: enterQualityGateSchema.nullable(),
  action: z.enum(["REJECT", "PASS"]),
  fired: z.array(z.string()),
});

type EnterQualityCase = z.infer<typeof enterQualityCaseSchema>;

function toOracleInput(c: EnterQualityCase): EnterQualityGates {
  return {
    "runner-drift-gate": c.input.runner_drift,
    "regime-gate": c.input.regime,
    "ta-gate": c.input.ta,
    "drift-gate": c.input.drift,
    "falling-knife-gate": c.input.falling_knife,
    "overextension-gate": c.input.overextension,
    "fee-il-gate": c.input.fee_il,
    "fee-volatility-gate": c.input.fee_volatility,
    "lvr-gate": c.input.lvr,
  };
}

export const enterQuality = {
  id: "enter-quality",
  fixture: "fixtures/enter-quality-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = enterQualityFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`enter-quality fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateEnterQualityOracle(toOracleInput(c));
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
    const cases = enterQualityFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(enterQualityRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`enter-quality blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateEnterQualityOracle(toOracleInput(c));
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
