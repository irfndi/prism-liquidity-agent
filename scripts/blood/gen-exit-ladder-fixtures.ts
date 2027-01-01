// Generates the Blood parity fixture table for the exit-ladder decision
// assembly (`native/blood/exit_ladder_kernels.blood`, orchestrator-v1 S4b).
//
// Oracle: `engine/blood-exit-ladder.ts` (`evaluateExitLadderOracle`), the
// integer mirror of the live normal-lane economic exit chain
// (`firstEconomicExit` in `engine/cycle/live-exit-evaluation.ts`). Every case
// is cross-checked against the live chain's own precedence rule (first firing
// gate in `EXIT_LADDER_GATES` order wins) so the winner, the EXIT/HOLD action,
// the confidence and the ordered firing-gate list stay 1:1 with today's
// production assembly. The table is exhaustive: all 2^8 gate combinations.
//
// Regenerate with: bun run scripts/blood/gen-exit-ladder-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_LADDER_GATES,
  emptyExitLadderGates,
  evaluateExitLadderOracle,
  exitLadderWireInput,
  type ExitLadderInput,
} from "../../engine/blood-exit-ladder.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/exit-ladder-cases.json",
);

interface ExitLadderExpectedFixture {
  readonly winner: string | null;
  readonly action: string;
  readonly confidence_ppm: number;
  readonly fired: readonly string[];
}

export interface ExitLadderCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean>;
  readonly expected: ExitLadderExpectedFixture;
}

export interface ExitLadderFixture {
  readonly cases: readonly ExitLadderCaseFixture[];
}

let cases: ExitLadderCaseFixture[] = [];

/** The live chain's own rule, derived from the input gates: the first firing
 *  gate in ladder order wins, else HOLD. Independent of the oracle's output so
 *  a reordered oracle cannot pass its own check. */
function liveChainWinner(input: ExitLadderInput) {
  const fired = EXIT_LADDER_GATES.filter((gate) => input.gates[gate]);
  const winner = fired[0] ?? null;
  return { winner, action: winner === null ? "HOLD" : "EXIT", fired };
}

function pushCase(input: ExitLadderInput): void {
  const expected = evaluateExitLadderOracle(input);
  const live = liveChainWinner(input);
  if (
    live.winner !== expected.winner ||
    live.action !== expected.action ||
    live.fired.join(",") !== expected.fired.join(",")
  ) {
    throw new Error(
      `oracle/production ladder mismatch for [${expected.fired.join(",")}]: oracle ${String(expected.winner)} (${expected.action}) vs live ${String(live.winner)} (${live.action})`,
    );
  }
  const name = expected.fired.length === 0 ? "hold" : expected.fired.join("+");
  cases.push({
    name,
    input: { ...exitLadderWireInput(input) },
    expected: {
      winner: expected.winner,
      action: expected.action,
      confidence_ppm: expected.confidencePpm,
      fired: [...expected.fired],
    },
  });
}

/** Every gate combination, in ladder-bit order (bit i = gate i fires). */
function exhaustiveCases(): void {
  const total = 1 << EXIT_LADDER_GATES.length;
  for (let mask = 0; mask < total; mask += 1) {
    const gates = emptyExitLadderGates();
    EXIT_LADDER_GATES.forEach((gate, index) => {
      gates[gate] = (mask & (1 << index)) !== 0;
    });
    pushCase({ gates });
  }
}

export function buildExitLadderFixture(): ExitLadderFixture {
  cases = [];
  exhaustiveCases();
  const names = new Set(cases.map((entry) => entry.name));
  if (names.size !== cases.length) throw new Error("exit-ladder fixture case names collide");
  if (cases.length !== 1 << EXIT_LADDER_GATES.length) {
    throw new Error(`exit-ladder fixture is not exhaustive: ${cases.length} cases`);
  }
  return { cases };
}

if (import.meta.main) {
  const fixture = buildExitLadderFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
