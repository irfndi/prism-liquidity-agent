// Parity family: exit-ladder decision assembly (orchestrator-v1 slice S4b).
//
// Oracle: `engine/blood-exit-ladder.ts` (`evaluateExitLadderOracle`), the
// integer mirror of the live normal-lane economic exit chain
// (`firstEconomicExit` in `engine/cycle/live-exit-evaluation.ts`). Fixtures
// come from `scripts/blood/gen-exit-ladder-fixtures.ts`; the Blood assembly
// lives in `native/blood/exit_ladder_kernels.blood`. Extracted from parity.ts
// to keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { evaluateExitLadderOracle, type ExitLadderInput } from "../../engine/blood-exit-ladder.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const exitLadderGateSchema = z.enum([
  "wave-riding",
  "volume-authenticity",
  "fee-decay",
  "fee-death",
  "fee-il",
  "yield-regression",
  "trailing-tp",
  "trailing-stop",
]);

const exitLadderInputSchema = z.object({
  wave_riding: z.boolean(),
  volume_auth: z.boolean(),
  fee_decay: z.boolean(),
  fee_death: z.boolean(),
  fee_il: z.boolean(),
  yield_regression: z.boolean(),
  trailing_tp: z.boolean(),
  trailing_stop: z.boolean(),
});

const exitLadderExpectedSchema = z.object({
  winner: exitLadderGateSchema.nullable(),
  action: z.enum(["EXIT", "HOLD"]),
  confidence_ppm: z.number().int().nonnegative(),
  fired: z.array(exitLadderGateSchema),
});

const exitLadderCaseSchema = z.object({
  name: z.string(),
  input: exitLadderInputSchema,
  expected: exitLadderExpectedSchema,
});

const exitLadderFixtureSchema = z.object({
  cases: z.array(exitLadderCaseSchema).min(1),
});

const exitLadderRowSchema = z.object({
  name: z.string(),
  winner: exitLadderGateSchema.nullable(),
  action: z.enum(["EXIT", "HOLD"]),
  confidence_ppm: z.number().int().nonnegative(),
  fired: z.array(z.string()),
});

type ExitLadderCase = z.infer<typeof exitLadderCaseSchema>;
type ExitLadderRow = z.infer<typeof exitLadderRowSchema>;

function toOracleInput(c: ExitLadderCase): ExitLadderInput {
  return {
    gates: {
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

function sameWinner(left: string | null, right: string | null): boolean {
  return left === right;
}

export const exitLadder = {
  id: "exit-ladder",
  fixture: "fixtures/exit-ladder-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = exitLadderFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`exit-ladder fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateExitLadderOracle(toOracleInput(c));
      if (!sameWinner(want.winner, c.expected.winner)) {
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
      if (want.fired.join(",") !== c.expected.fired.join(",")) {
        stale.push(
          `${c.name}.fired: TS now [${want.fired.join(",")}], fixture [${c.expected.fired.join(",")}]`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = exitLadderFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(exitLadderRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`exit-ladder blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got: ExitLadderRow | undefined = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateExitLadderOracle(toOracleInput(c));
      const diffs: Diff[] = [];
      if (!sameWinner(got.winner, want.winner)) {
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
      if (got.fired.join(",") !== want.fired.join(",")) {
        diffs.push(`${c.name}.fired: blood [${got.fired.join(",")}] ts [${want.fired.join(",")}]`);
      }
      return diffs;
    });
  },
};
