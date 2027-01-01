// Generates the Blood parity fixture table for the enter-quality decision
// assembly (`native/blood/enter_quality_kernels.blood`, orchestrator-v1 S4d).
//
// Oracle: `engine/blood-enter-quality.ts` (`evaluateEnterQualityOracle`), the
// integer mirror of the shared ENTER quality gate ladder
// (`checkEnterQualityGates` in `engine/cycle/live-entry-gates.ts`). Every case
// is cross-checked against the live chain's own ordering rule (the first firing
// gate rejects) so the winner, the action and the ordered firing-gate list stay
// 1:1 with today's production assembly.
//
// Coverage: all 2^9 gate combinations (bit i = gate i fires).
//
// Regenerate with: bun run scripts/blood/gen-enter-quality-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ENTER_QUALITY_GATES,
  emptyEnterQualityGates,
  enterQualityWireInput,
  evaluateEnterQualityOracle,
  type EnterQualityGate,
  type EnterQualityGates,
} from "../../engine/blood-enter-quality.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/enter-quality-cases.json",
);

interface EnterQualityExpectedFixture {
  readonly winner: string | null;
  readonly action: string;
  readonly fired: readonly string[];
}

export interface EnterQualityCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean>;
  readonly expected: EnterQualityExpectedFixture;
}

export interface EnterQualityFixture {
  readonly cases: readonly EnterQualityCaseFixture[];
}

/** The live chain's own rule, restated from the inputs. Independent of the
 *  oracle's output so a reordered oracle cannot pass its own check. */
function liveChainOutcome(gates: EnterQualityGates) {
  const fired: EnterQualityGate[] = [];
  for (const gate of ENTER_QUALITY_GATES) {
    if (gates[gate]) fired.push(gate);
  }
  const winner = fired[0] ?? null;
  const action: "REJECT" | "PASS" = winner === null ? "PASS" : "REJECT";
  return { winner, action, fired };
}

export function buildEnterQualityFixture(): EnterQualityFixture {
  const cases: EnterQualityCaseFixture[] = [];
  const total = 1 << ENTER_QUALITY_GATES.length;
  for (let mask = 0; mask < total; mask += 1) {
    const gates = emptyEnterQualityGates();
    ENTER_QUALITY_GATES.forEach((gate, index) => {
      gates[gate] = (mask & (1 << index)) !== 0;
    });
    const name = `eq:${ENTER_QUALITY_GATES.filter((gate) => gates[gate]).join("+") || "none"}`;
    const expected = evaluateEnterQualityOracle(gates);
    const live = liveChainOutcome(gates);
    if (
      live.winner !== expected.winner ||
      live.action !== expected.action ||
      live.fired.join(",") !== expected.fired.join(",")
    ) {
      throw new Error(
        `oracle/production enter-quality mismatch for ${name}: oracle ${String(expected.winner)} (${expected.action}, [${expected.fired.join(",")}]) vs live ${String(live.winner)} (${live.action}, [${live.fired.join(",")}])`,
      );
    }
    cases.push({
      name,
      input: { ...enterQualityWireInput(gates) },
      expected: {
        winner: expected.winner,
        action: expected.action,
        fired: [...expected.fired],
      },
    });
  }
  if (new Set(cases.map((entry) => entry.name)).size !== cases.length) {
    throw new Error("enter-quality fixture case names collide");
  }
  return { cases };
}

if (import.meta.main) {
  const fixture = buildEnterQualityFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
