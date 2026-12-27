// Generates the Blood parity fixture table for the copy-signal policy kernels
// (`native/blood/copy_signal_kernels.blood`).
//
// Oracles:
// - `isBlizzDisqualified` and `blizzBoostIncluded` in
//   `engine/blizz-wallet-service.ts`
// - `compileFollowerCopySignalV2` in `engine/copy-signal-v2.ts`
//
// Regenerate with: bun run scripts/blood/gen-copy-signal-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  blizzBoostIncluded,
  isBlizzDisqualified,
  type BlizzVerdictCode,
} from "../../engine/blizz-wallet-service.js";
import {
  compileFollowerCopySignalV2,
  type CopySignalV2Action,
  type CopySignalV2Envelope,
  type FollowerCopySignalV2Candidate,
  type FollowerCopySignalV2Context,
  type FollowerCopySignalV2Input,
} from "../../engine/copy-signal-v2.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/copy-signal-cases.json",
);

const VERDICT_CODES: ReadonlyArray<readonly [number, BlizzVerdictCode | null | undefined]> = [
  [0, null],
  [1, "copy_small"],
  [2, "copy_buys_set_stops"],
  [3, "watch"],
  [4, "do_not_copy"],
  [5, "no_data"],
  [6, undefined],
];

const ACTIONS: ReadonlyArray<readonly [number, CopySignalV2Action]> = [
  [1, "ENTER"],
  [2, "HOLD"],
  [3, "REBALANCE"],
  [4, "EXIT"],
];

function probeVerdict(code: number): BlizzVerdictCode | null | undefined {
  return VERDICT_CODES.find(([value]) => value === code)?.[1];
}

function validEnvelope(action: CopySignalV2Action): CopySignalV2Envelope {
  return {
    schemaVersion: 2,
    feedId: "fixture-feed",
    seq: 1,
    creatorHandle: "@fixture",
    creatorWallet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    poolAddress: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    action,
    confidence: 0.8,
    observedAt: 1_700_000_000_000,
    expiresAt: 1_700_003_600_000,
    signature: Buffer.alloc(64, 1).toString("base64"),
  };
}

function signalInput(
  validSignal: boolean,
  action: CopySignalV2Action | null,
): FollowerCopySignalV2Input {
  if (!validSignal) return { ok: false, code: "signature_invalid", reason: "fixture" };
  return { ok: true, envelope: validEnvelope(action ?? "HOLD") };
}

function followerContext(
  localExit: boolean,
  action: CopySignalV2Action | null,
): FollowerCopySignalV2Context {
  return action === "ENTER" ? { localExit, localCapUsd: 100 } : { localExit };
}

function actionCode(candidate: FollowerCopySignalV2Candidate): number {
  switch (candidate.action) {
    case "ENTER":
      return 1;
    case "HOLD":
      return 2;
    case "REBALANCE":
      return 3;
    case "EXIT":
      return 4;
    default:
      return 0;
  }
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
    expected_disqualifies: isBlizzDisqualified(probeVerdict(code)),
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
        expected_included: blizzBoostIncluded(allowlisted, probeVerdict(code)),
      });
    }
  }
  return rows;
}

function followerRows(): FollowerRow[] {
  const rows: FollowerRow[] = [];
  for (const validSignal of [false, true]) {
    for (const localExit of [false, true]) {
      for (const [creatorAction, action] of ACTIONS) {
        const candidate = compileFollowerCopySignalV2(
          signalInput(validSignal, action),
          followerContext(localExit, action),
        );
        rows.push({
          name: `valid_${validSignal}_local_exit_${localExit}_action_${creatorAction}`,
          local_exit: localExit,
          valid_signal: validSignal,
          creator_action: creatorAction,
          expected_action_code: actionCode(candidate),
        });
      }
      if (!validSignal) {
        const unknown = compileFollowerCopySignalV2(
          signalInput(validSignal, null),
          followerContext(localExit, null),
        );
        rows.push({
          name: `valid_${validSignal}_local_exit_${localExit}_action_9`,
          local_exit: localExit,
          valid_signal: validSignal,
          creator_action: 9,
          expected_action_code: actionCode(unknown),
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
