// Generates the Blood parity fixture table for the capacity-style ENTER skip
// ladder decision assembly (`native/blood/enter_skip_kernels.blood`,
// orchestrator-v1 S4e).
//
// Oracle: `engine/blood-enter-skip.ts` (`evaluateEnterSkipOracle`), the integer
// mirror of the capacity-style ENTER skip ladder (`runEnterQualityGates` in
// `engine/cycle/live-enter-quality-gates.ts`). Every case is cross-checked
// against the live chain's own ordering rule (the first firing gate skips the
// ENTER) so the winner, the action and the ordered firing-gate list stay 1:1
// with today's production assembly.
//
// Coverage: all 2^6 gate combinations (bit i = gate i fires).
//
// Regenerate with: bun run scripts/blood/gen-enter-skip-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ENTER_SKIP_GATES,
  emptyEnterSkipGates,
  enterSkipWireInput,
  evaluateEnterSkipOracle,
  type EnterSkipGate,
  type EnterSkipGates,
} from "../../engine/blood-enter-skip.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/enter-skip-cases.json",
);

interface EnterSkipExpectedFixture {
  readonly winner: string | null;
  readonly action: string;
  readonly fired: readonly string[];
}

export interface EnterSkipCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean>;
  readonly expected: EnterSkipExpectedFixture;
}

export interface EnterSkipFixture {
  readonly cases: readonly EnterSkipCaseFixture[];
}

/** The live chain's own rule, restated from the inputs. Independent of the
 *  oracle's output so a reordered oracle cannot pass its own check. */
function liveChainOutcome(gates: EnterSkipGates) {
  const fired: EnterSkipGate[] = [];
  for (const gate of ENTER_SKIP_GATES) {
    if (gates[gate]) fired.push(gate);
  }
  const winner = fired[0] ?? null;
  const action: "SKIP" | "PROCEED" = winner === null ? "PROCEED" : "SKIP";
  return { winner, action, fired };
}

export function buildEnterSkipFixture(): EnterSkipFixture {
  const cases: EnterSkipCaseFixture[] = [];
  const total = 1 << ENTER_SKIP_GATES.length;
  for (let mask = 0; mask < total; mask += 1) {
    const gates = emptyEnterSkipGates();
    ENTER_SKIP_GATES.forEach((gate, index) => {
      gates[gate] = (mask & (1 << index)) !== 0;
    });
    const name = `es:${ENTER_SKIP_GATES.filter((gate) => gates[gate]).join("+") || "none"}`;
    const expected = evaluateEnterSkipOracle(gates);
    const live = liveChainOutcome(gates);
    if (
      live.winner !== expected.winner ||
      live.action !== expected.action ||
      live.fired.join(",") !== expected.fired.join(",")
    ) {
      throw new Error(
        `oracle/production enter-skip mismatch for ${name}: oracle ${String(expected.winner)} (${expected.action}, [${expected.fired.join(",")}]) vs live ${String(live.winner)} (${live.action}, [${live.fired.join(",")}])`,
      );
    }
    cases.push({
      name,
      input: { ...enterSkipWireInput(gates) },
      expected: {
        winner: expected.winner,
        action: expected.action,
        fired: [...expected.fired],
      },
    });
  }
  if (new Set(cases.map((entry) => entry.name)).size !== cases.length) {
    throw new Error("enter-skip fixture case names collide");
  }
  return { cases };
}

if (import.meta.main) {
  const fixture = buildEnterSkipFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
