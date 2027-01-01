// Parity family: exit-ordering decision assembly (orchestrator-v1 slice S4c).
//
// Oracle: `engine/blood-exit-ordering.ts` (`evaluateExitOrderingOracle`), the
// integer mirror of the deterministic capital-protection ladder
// (`checkDeterministicExits`) plus `decidePositionExit`'s ordering in
// `engine/cycle/live-exit-evaluation.ts`. Fixtures come from
// `scripts/blood/gen-exit-ordering-fixtures.ts`; the Blood assembly lives in
// `native/blood/exit_ordering_kernels.blood`. Extracted from parity.ts to keep
// that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  evaluateExitOrderingOracle,
  type ExitOrderingInput,
} from "../../engine/blood-exit-ordering.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const deterministicExitGateSchema = z.enum([
  "lifecycle",
  "ta-exhaustion",
  "ta-profit-lock",
  "w15",
  "il-dominance",
  "loss-cap",
  "tremor",
  "thesis-break",
  "dust",
  "tvl-drop",
  "age",
]);

const economicExitGateSchema = z.enum([
  "wave-riding",
  "volume-authenticity",
  "fee-decay",
  "fee-death",
  "fee-il",
  "yield-regression",
  "trailing-tp",
  "trailing-stop",
]);

const exitOrderingOutcomeSchema = z.enum([
  "bonus-stage",
  "lifecycle",
  "ta-exhaustion",
  "ta-profit-lock",
  "w15",
  "il-dominance",
  "loss-cap",
  "tremor",
  "thesis-break",
  "dust",
  "tvl-drop",
  "age",
  "wave-riding",
  "volume-authenticity",
  "fee-decay",
  "fee-death",
  "fee-il",
  "yield-regression",
  "trailing-tp",
  "trailing-stop",
  "scale-in",
]);

const exitOrderingInputSchema = z.object({
  bonus_forced: z.boolean(),
  bonus_active: z.boolean(),
  maker_unwind_active: z.boolean(),
  pool_state_fresh: z.boolean(),
  scale_in: z.boolean(),
  lifecycle: z.boolean(),
  ta_exhaustion: z.boolean(),
  ta_profit_lock: z.boolean(),
  w15: z.boolean(),
  il_dominance: z.boolean(),
  loss_cap: z.boolean(),
  tremor: z.boolean(),
  thesis_break: z.boolean(),
  dust: z.boolean(),
  tvl_drop: z.boolean(),
  age: z.boolean(),
  wave_riding: z.boolean(),
  volume_auth: z.boolean(),
  fee_decay: z.boolean(),
  fee_death: z.boolean(),
  fee_il: z.boolean(),
  yield_regression: z.boolean(),
  trailing_tp: z.boolean(),
  trailing_stop: z.boolean(),
});

const exitOrderingExpectedSchema = z.object({
  winner: exitOrderingOutcomeSchema.nullable(),
  action: z.enum(["EXIT", "REBALANCE", "HOLD"]),
  confidence_ppm: z.number().int().nonnegative(),
  deterministic_fired: z.array(deterministicExitGateSchema),
  economic_fired: z.array(economicExitGateSchema),
});

const exitOrderingCaseSchema = z.object({
  name: z.string(),
  input: exitOrderingInputSchema,
  expected: exitOrderingExpectedSchema,
});

const exitOrderingFixtureSchema = z.object({
  cases: z.array(exitOrderingCaseSchema).min(1),
});

const exitOrderingRowSchema = z.object({
  name: z.string(),
  winner: exitOrderingOutcomeSchema.nullable(),
  action: z.enum(["EXIT", "REBALANCE", "HOLD"]),
  confidence_ppm: z.number().int().nonnegative(),
  deterministic_fired: z.array(z.string()),
  economic_fired: z.array(z.string()),
});

type ExitOrderingCase = z.infer<typeof exitOrderingCaseSchema>;

function toOracleInput(c: ExitOrderingCase): ExitOrderingInput {
  return {
    bonusForced: c.input.bonus_forced,
    bonusActive: c.input.bonus_active,
    makerUnwindActive: c.input.maker_unwind_active,
    poolStateFresh: c.input.pool_state_fresh,
    scaleIn: c.input.scale_in,
    deterministic: {
      lifecycle: c.input.lifecycle,
      "ta-exhaustion": c.input.ta_exhaustion,
      "ta-profit-lock": c.input.ta_profit_lock,
      w15: c.input.w15,
      "il-dominance": c.input.il_dominance,
      "loss-cap": c.input.loss_cap,
      tremor: c.input.tremor,
      "thesis-break": c.input.thesis_break,
      dust: c.input.dust,
      "tvl-drop": c.input.tvl_drop,
      age: c.input.age,
    },
    economic: {
      "wave-riding": c.input.wave_riding,
      "volume-authenticity": c.input.volume_auth,
      "fee-decay": c.input.fee_decay,
      "fee-death": c.input.fee_death,
      "fee-il": c.input.fee_il,
      "yield-regression": c.input.yield_regression,
      "trailing-tp": c.input.trailing_tp,
      "trailing-stop": c.input.trailing_stop,
    },
  };
}

export const exitOrdering = {
  id: "exit-ordering",
  fixture: "fixtures/exit-ordering-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = exitOrderingFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`exit-ordering fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateExitOrderingOracle(toOracleInput(c));
      if (want.winner !== c.expected.winner) {
        stale.push(
          `${c.name}.winner: TS now ${String(want.winner)}, fixture ${String(c.expected.winner)}`,
        );
      }
      if (want.action !== c.expected.action) {
        stale.push(`${c.name}.action: TS now ${want.action}, fixture ${c.expected.action}`);
      }
      if (want.confidencePpm !== c.expected.confidence_ppm) {
        stale.push(
          `${c.name}.confidence_ppm: TS now ${want.confidencePpm}, fixture ${c.expected.confidence_ppm}`,
        );
      }
      if (want.deterministicFired.join(",") !== c.expected.deterministic_fired.join(",")) {
        stale.push(
          `${c.name}.deterministic_fired: TS now [${want.deterministicFired.join(",")}], fixture [${c.expected.deterministic_fired.join(",")}]`,
        );
      }
      if (want.economicFired.join(",") !== c.expected.economic_fired.join(",")) {
        stale.push(
          `${c.name}.economic_fired: TS now [${want.economicFired.join(",")}], fixture [${c.expected.economic_fired.join(",")}]`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = exitOrderingFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(exitOrderingRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`exit-ordering blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateExitOrderingOracle(toOracleInput(c));
      const diffs: Diff[] = [];
      if (got.winner !== want.winner) {
        diffs.push(`${c.name}.winner: blood ${String(got.winner)} ts ${String(want.winner)}`);
      }
      if (got.action !== want.action) {
        diffs.push(`${c.name}.action: blood ${got.action} ts ${want.action}`);
      }
      if (got.confidence_ppm !== want.confidencePpm) {
        diffs.push(
          `${c.name}.confidence_ppm: blood ${got.confidence_ppm} ts ${want.confidencePpm}`,
        );
      }
      if (got.deterministic_fired.join(",") !== want.deterministicFired.join(",")) {
        diffs.push(
          `${c.name}.deterministic_fired: blood [${got.deterministic_fired.join(",")}] ts [${want.deterministicFired.join(",")}]`,
        );
      }
      if (got.economic_fired.join(",") !== want.economicFired.join(",")) {
        diffs.push(
          `${c.name}.economic_fired: blood [${got.economic_fired.join(",")}] ts [${want.economicFired.join(",")}]`,
        );
      }
      return diffs;
    });
  },
};
