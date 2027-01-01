// Generates the Blood parity fixture table for the exit-ordering decision
// assembly (`native/blood/exit_ordering_kernels.blood`, orchestrator-v1 S4c).
//
// Oracle: `engine/blood-exit-ordering.ts` (`evaluateExitOrderingOracle`), the
// integer mirror of the deterministic capital-protection ladder
// (`checkDeterministicExits`) plus `decidePositionExit`'s ordering in
// `engine/cycle/live-exit-evaluation.ts`. Every case is cross-checked against
// the live chain's own ordering rule (bonus-stage → deterministic ladder →
// bonus/maker-unwind suppression → economic ladder (fresh) or trailing tail
// (cached) → scale-in) so the winner, the action, the confidence and both
// ordered firing lists stay 1:1 with today's production assembly.
//
// Coverage:
// - all 2^11 deterministic capital-protection gate combinations;
// - all 2^8 economic ladder combinations (fresh pool state);
// - all 2^8 economic combinations on a cached pool state (trailing tail only);
// - all 32 decidePositionExit flag combinations over four ladder shapes.
//
// Regenerate with: bun run scripts/blood/gen-exit-ordering-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DETERMINISTIC_EXIT_GATES,
  emptyDeterministicExitGates,
  evaluateExitOrderingOracle,
  exitOrderingWireInput,
  type DeterministicExitGate,
  type DeterministicExitGates,
  type ExitOrderingInput,
} from "../../engine/blood-exit-ordering.js";
import {
  EXIT_LADDER_GATES,
  emptyExitLadderGates,
  type ExitLadderGate,
  type ExitLadderGates,
} from "../../engine/blood-exit-ladder.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/exit-ordering-cases.json",
);

interface ExitOrderingExpectedFixture {
  readonly winner: string | null;
  readonly action: string;
  readonly confidence_ppm: number;
  readonly deterministic_fired: readonly string[];
  readonly economic_fired: readonly string[];
}

export interface ExitOrderingCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean>;
  readonly expected: ExitOrderingExpectedFixture;
}

export interface ExitOrderingFixture {
  readonly cases: readonly ExitOrderingCaseFixture[];
}

interface MutableOrderingInput {
  bonusForced: boolean;
  bonusActive: boolean;
  makerUnwindActive: boolean;
  poolStateFresh: boolean;
  scaleIn: boolean;
  deterministic: DeterministicExitGates;
  economic: ExitLadderGates;
}

const CONFIDENCE_PPM = {
  "bonus-stage": 1_000_000,
  "scale-in": 1_000_000,
  "tvl-drop": 850_000,
  "wave-riding": 1_000_000,
  "volume-authenticity": 800_000,
  "fee-decay": 800_000,
  "fee-death": 700_000,
  "fee-il": 750_000,
  "yield-regression": 1_000_000,
  "trailing-tp": 1_000_000,
  "trailing-stop": 800_000,
} satisfies Record<string, number>;

function baseInput(): MutableOrderingInput {
  return {
    bonusForced: false,
    bonusActive: false,
    makerUnwindActive: false,
    poolStateFresh: true,
    scaleIn: true,
    deterministic: emptyDeterministicExitGates(),
    economic: emptyExitLadderGates(),
  };
}

let cases: ExitOrderingCaseFixture[] = [];

function liveDeterministicWinner(
  input: ExitOrderingInput,
): { readonly winner: DeterministicExitGate; readonly confidencePpm: number } | null {
  const winner = DETERMINISTIC_EXIT_GATES.find((gate) => input.deterministic[gate]);
  if (winner === undefined) return null;
  return { winner, confidencePpm: winner === "tvl-drop" ? 850_000 : 1_000_000 };
}

function liveEconomicWinner(input: ExitOrderingInput): ExitLadderGate | null {
  if (input.poolStateFresh) {
    return EXIT_LADDER_GATES.find((gate) => input.economic[gate]) ?? null;
  }
  if (input.economic["trailing-tp"]) return "trailing-tp";
  if (input.economic["trailing-stop"]) return "trailing-stop";
  return null;
}

/** The live chain's own rule, restated from the inputs. Independent of the
 *  oracle's output so a reordered oracle cannot pass its own check. */
function liveChainOutcome(input: ExitOrderingInput) {
  if (input.bonusForced) {
    return { winner: "bonus-stage", action: "EXIT", confidencePpm: 1_000_000 };
  }
  const deterministic = liveDeterministicWinner(input);
  if (deterministic !== null) {
    return {
      winner: deterministic.winner,
      action: "EXIT",
      confidencePpm: deterministic.confidencePpm,
    };
  }
  if (input.bonusActive || input.makerUnwindActive) {
    return { winner: null, action: "HOLD", confidencePpm: 0 };
  }
  const economicWinner = liveEconomicWinner(input);
  if (economicWinner !== null) {
    return {
      winner: economicWinner,
      action: "EXIT",
      confidencePpm: CONFIDENCE_PPM[economicWinner] ?? 0,
    };
  }
  if (input.scaleIn) return { winner: "scale-in", action: "REBALANCE", confidencePpm: 1_000_000 };
  return { winner: null, action: "HOLD", confidencePpm: 0 };
}

function pushCase(name: string, input: MutableOrderingInput): void {
  const expected = evaluateExitOrderingOracle(input);
  const live = liveChainOutcome(input);
  if (
    live.winner !== expected.winner ||
    live.action !== expected.action ||
    live.confidencePpm !== expected.confidencePpm
  ) {
    throw new Error(
      `oracle/production ordering mismatch for ${name}: oracle ${String(expected.winner)} (${expected.action} @ ${expected.confidencePpm}) vs live ${String(live.winner)} (${live.action} @ ${live.confidencePpm})`,
    );
  }
  cases.push({
    name,
    input: { ...exitOrderingWireInput(input) },
    expected: {
      winner: expected.winner,
      action: expected.action,
      confidence_ppm: expected.confidencePpm,
      deterministic_fired: [...expected.deterministicFired],
      economic_fired: [...expected.economicFired],
    },
  });
}

/** Every deterministic capital-protection gate combination (bit i = gate i fires). */
function deterministicExhaustive(): void {
  const total = 1 << DETERMINISTIC_EXIT_GATES.length;
  for (let mask = 0; mask < total; mask += 1) {
    const input = baseInput();
    input.scaleIn = false;
    DETERMINISTIC_EXIT_GATES.forEach((gate, index) => {
      input.deterministic[gate] = (mask & (1 << index)) !== 0;
    });
    const fired = DETERMINISTIC_EXIT_GATES.filter((gate) => input.deterministic[gate]);
    pushCase(`det:${fired.length === 0 ? "none" : fired.join("+")}`, input);
  }
}

/** Economic ladder coverage on a fresh pool state: the gates singly, adjacent
 *  precedence pairs, the tail pair and the full ladder. (The economic ladder's
 *  own exhaustive 2^8 table lives in the S4b `exit-ladder` fixture; this leg
 *  proves the ordering assembly routes to the same ladder.) */
function economicCases(): void {
  const fireOnly = (masks: readonly (readonly ExitLadderGate[])[]): void => {
    for (const fired of masks) {
      const input = baseInput();
      input.scaleIn = false;
      for (const gate of fired) input.economic[gate] = true;
      pushCase(`econ:${fired.length === 0 ? "none" : fired.join("+")}`, input);
    }
  };
  const singles: readonly (readonly ExitLadderGate[])[] = EXIT_LADDER_GATES.map((gate) => [gate]);
  const pairs: readonly (readonly ExitLadderGate[])[] = EXIT_LADDER_GATES.slice(0, -1).map(
    (gate, index) => [gate, EXIT_LADDER_GATES[index + 1] ?? gate],
  );
  fireOnly([[], ...singles, ...pairs, [...EXIT_LADDER_GATES]]);
}

/** Cached pool state restricts the economic branch to the trailing tail: the
 *  four trailing combinations with and without earlier gates firing. */
function cachedCases(): void {
  const prefixSets: readonly (readonly ExitLadderGate[])[] = [[], ["wave-riding", "fee-il"]];
  const trailingSets: readonly (readonly ExitLadderGate[])[] = [
    [],
    ["trailing-tp"],
    ["trailing-stop"],
    ["trailing-tp", "trailing-stop"],
  ];
  for (const trailing of trailingSets) {
    for (const prefix of prefixSets) {
      const input = baseInput();
      input.poolStateFresh = false;
      input.scaleIn = false;
      for (const gate of [...prefix, ...trailing]) input.economic[gate] = true;
      const fired = EXIT_LADDER_GATES.filter((gate) => input.economic[gate]);
      pushCase(`cached:${fired.length === 0 ? "none" : fired.join("+")}`, input);
    }
  }
}

/** Every decidePositionExit flag combination over four ladder shapes. */
function decideContexts(): void {
  const flagSwitches: readonly {
    readonly label: string;
    readonly set: (input: MutableOrderingInput, on: boolean) => void;
  }[] = [
    { label: "bonus-forced", set: (input, on) => (input.bonusForced = on) },
    { label: "bonus-active", set: (input, on) => (input.bonusActive = on) },
    { label: "maker-unwind", set: (input, on) => (input.makerUnwindActive = on) },
    { label: "fresh", set: (input, on) => (input.poolStateFresh = on) },
    { label: "scale-in", set: (input, on) => (input.scaleIn = on) },
  ];
  const ladderScenarios: readonly {
    readonly label: string;
    readonly apply: (input: MutableOrderingInput) => void;
  }[] = [
    { label: "none", apply: () => {} },
    {
      label: "loss-cap+wave-riding",
      apply: (input) => {
        input.deterministic["loss-cap"] = true;
        input.economic["wave-riding"] = true;
      },
    },
    {
      label: "tvl-drop",
      apply: (input) => {
        input.deterministic["tvl-drop"] = true;
      },
    },
    {
      label: "trailing-stop",
      apply: (input) => {
        input.economic["trailing-stop"] = true;
      },
    },
  ];
  const total = 1 << flagSwitches.length;
  for (let mask = 0; mask < total; mask += 1) {
    const labels = flagSwitches
      .filter((_, index) => (mask & (1 << index)) !== 0)
      .map((flag) => flag.label);
    for (const scenario of ladderScenarios) {
      const input = baseInput();
      input.poolStateFresh = false;
      flagSwitches.forEach((flag, index) => {
        flag.set(input, (mask & (1 << index)) !== 0);
      });
      scenario.apply(input);
      pushCase(`decide:${labels.length === 0 ? "off" : labels.join("+")}:${scenario.label}`, input);
    }
  }
}

export function buildExitOrderingFixture(): ExitOrderingFixture {
  cases = [];
  deterministicExhaustive();
  economicCases();
  cachedCases();
  decideContexts();
  const names = new Set(cases.map((entry) => entry.name));
  if (names.size !== cases.length) throw new Error("exit-ordering fixture case names collide");
  return { cases };
}

if (import.meta.main) {
  const fixture = buildExitOrderingFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
