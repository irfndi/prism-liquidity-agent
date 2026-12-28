// Generates the Blood parity fixture table for the copy-signal policy kernels
// (`native/blood/copy_signal_kernels.blood`).
//
// Oracles: the frozen fixture-authoring copy in
// `scripts/blood/oracle-copy-signal.ts` (the production TypeScript mirrors
// were retired when the family became Blood primary, Phase 4 batch 19).
//
// Regenerate with: bun run scripts/blood/gen-copy-signal-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  blizzBoostIncludedOracle,
  followerActionCodeOracle,
  isBlizzDisqualifiedOracle,
  type CopySignalVerdictCode,
} from "./oracle-copy-signal.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/copy-signal-cases.json",
);

const VERDICT_CODES: ReadonlyArray<readonly [number, CopySignalVerdictCode | null | undefined]> = [
  [0, null],
  [1, "copy_small"],
  [2, "copy_buys_set_stops"],
  [3, "watch"],
  [4, "do_not_copy"],
  [5, "no_data"],
  [6, undefined],
];

const ACTIONS: ReadonlyArray<readonly [number, number]> = [
  [1, 1],
  [2, 2],
  [3, 3],
  [4, 4],
];

function probeVerdict(code: number): CopySignalVerdictCode | null | undefined {
  return VERDICT_CODES.find(([value]) => value === code)?.[1];
}

interface VerdictRow {
  readonly name: string;
  readonly code: number;
  readonly expected_disqualifies: boolean;
}

interface BoostRow {
  readonly name: string;
  readonly allowlisted: boolean;
  readonly code: number;
  readonly expected_included: boolean;
}

interface FollowerRow {
  readonly name: string;
  readonly local_exit: boolean;
  readonly valid_signal: boolean;
  readonly creator_action: number;
  readonly expected_action_code: number;
}

function verdictRows(): VerdictRow[] {
  return VERDICT_CODES.map(([code]) => ({
    name: `code_${code}`,
    code,
    expected_disqualifies: isBlizzDisqualifiedOracle(probeVerdict(code)),
  }));
}

function boostRows(): BoostRow[] {
  const rows: BoostRow[] = [];
  for (const allowlisted of [false, true]) {
    for (const [code] of VERDICT_CODES) {
      rows.push({
        name: `allow_${allowlisted}_code_${code}`,
        allowlisted,
        code,
        expected_included: blizzBoostIncludedOracle(allowlisted, probeVerdict(code)),
      });
    }
  }
  return rows;
}

function followerRows(): FollowerRow[] {
  const rows: FollowerRow[] = [];
  for (const validSignal of [false, true]) {
    for (const localExit of [false, true]) {
      for (const [creatorAction] of ACTIONS) {
        rows.push({
          name: `valid_${validSignal}_local_exit_${localExit}_action_${creatorAction}`,
          local_exit: localExit,
          valid_signal: validSignal,
          creator_action: creatorAction,
          expected_action_code: followerActionCodeOracle(localExit, validSignal, creatorAction),
        });
      }
      if (!validSignal) {
        rows.push({
          name: `valid_${validSignal}_local_exit_${localExit}_action_9`,
          local_exit: localExit,
          valid_signal: validSignal,
          creator_action: 9,
          expected_action_code: followerActionCodeOracle(localExit, validSignal, 9),
        });
      }
    }
  }
  return rows;
}

const fixture = {
  blizz_verdict: verdictRows(),
  blizz_boost: boostRows(),
  follower_action: followerRows(),
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(
  `copy-signal fixtures: ${fixture.blizz_verdict.length} verdict, ${fixture.blizz_boost.length} boost, ${fixture.follower_action.length} follower rows`,
);
