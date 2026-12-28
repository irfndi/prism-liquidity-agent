// Parity family: copy-signal follower policy kernels.
//
// TS oracles are `isBlizzDisqualified`, `blizzBoostIncluded` in
// `engine/blizz-wallet-service.ts` and `compileFollowerCopySignalV2` in
// `engine/copy-signal-v2.ts`; fixtures come from
// `scripts/blood/gen-copy-signal-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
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

const verdictCase = z.object({
  name: z.string(),
  code: z.number().int().min(0),
  expected_disqualifies: z.boolean(),
});

const boostCase = z.object({
  name: z.string(),
  allowlisted: z.boolean(),
  code: z.number().int().min(0),
  expected_included: z.boolean(),
});

const followerCase = z.object({
  name: z.string(),
  local_exit: z.boolean(),
  valid_signal: z.boolean(),
  creator_action: z.number().int().min(0),
  expected_action_code: z.number().int().min(0).max(4),
});

const copySignalFixture = z.object({
  blizz_verdict: z.array(verdictCase).min(1),
  blizz_boost: z.array(boostCase).min(1),
  follower_action: z.array(followerCase).min(1),
});

const copySignalRow = z.object({
  family: z.enum(["blizz_verdict", "blizz_boost", "follower_action"]),
  name: z.string(),
  verdict: z.union([z.boolean(), z.number().int().min(0)]),
});

type VerdictCase = z.infer<typeof verdictCase>;
type BoostCase = z.infer<typeof boostCase>;
type FollowerCase = z.infer<typeof followerCase>;
type CopySignalFixture = z.infer<typeof copySignalFixture>;
type CopySignalRow = z.infer<typeof copySignalRow>;

function actionForCode(code: number): CopySignalV2Action | null {
  switch (code) {
    case 1:
      return "ENTER";
    case 2:
      return "HOLD";
    case 3:
      return "REBALANCE";
    case 4:
      return "EXIT";
    default:
      return null;
  }
}

function probeVerdict(code: number): BlizzVerdictCode | null | undefined {
  if (code === 0) return null;
  switch (code) {
    case 1:
      return "copy_small";
    case 2:
      return "copy_buys_set_stops";
    case 3:
      return "watch";
    case 4:
      return "do_not_copy";
    case 5:
      return "no_data";
    case 6:
      return undefined;
    default:
      return undefined;
  }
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

function followerInput(c: FollowerCase): FollowerCopySignalV2Input {
  if (!c.valid_signal) return { ok: false, code: "signature_invalid", reason: "fixture" };
  return { ok: true, envelope: validEnvelope(actionForCode(c.creator_action) ?? "HOLD") };
}

function followerContext(c: FollowerCase): FollowerCopySignalV2Context {
  const context = { localExit: c.local_exit };
  return c.creator_action === 1 ? { ...context, localCapUsd: 100 } : context;
}

function expectVerdict(c: VerdictCase): boolean {
  return isBlizzDisqualified(probeVerdict(c.code));
}

function expectBoost(c: BoostCase): boolean {
  return blizzBoostIncluded(c.allowlisted, probeVerdict(c.code));
}

function expectFollower(c: FollowerCase): number {
  return actionCode(compileFollowerCopySignalV2(followerInput(c), followerContext(c)));
}

function checkVerdictRow(c: VerdictCase): Diff[] {
  const want = expectVerdict(c);
  if (want !== c.expected_disqualifies) {
    return [`${c.name}.expected_disqualifies: TS now ${want}, fixture ${c.expected_disqualifies}`];
  }
  return [];
}

function checkBoostRow(c: BoostCase): Diff[] {
  const want = expectBoost(c);
  if (want !== c.expected_included) {
    return [`${c.name}.expected_included: TS now ${want}, fixture ${c.expected_included}`];
  }
  return [];
}

function checkFollowerRow(c: FollowerCase): Diff[] {
  const want = expectFollower(c);
  if (want !== c.expected_action_code) {
    return [`${c.name}.expected_action_code: TS now ${want}, fixture ${c.expected_action_code}`];
  }
  return [];
}

function compareRows(f: CopySignalFixture, rows: ReadonlyArray<CopySignalRow>): Diff[] {
  const expected: CopySignalRow[] = [
    ...f.blizz_verdict.map((c) => ({
      family: "blizz_verdict" as const,
      name: c.name,
      verdict: c.expected_disqualifies,
    })),
    ...f.blizz_boost.map((c) => ({
      family: "blizz_boost" as const,
      name: c.name,
      verdict: c.expected_included,
    })),
    ...f.follower_action.map((c) => ({
      family: "follower_action" as const,
      name: c.name,
      verdict: c.expected_action_code,
    })),
  ];
  if (rows.length !== expected.length) {
    return [`row count blood=${rows.length} fixture=${expected.length}`];
  }
  const diffs: Diff[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index]!;
    const got = rows[index];
    if (got === undefined || got.family !== want.family || got.name !== want.name) {
      diffs.push(`${want.name}: row ${index} is ${got?.family}/${got?.name}`);
      continue;
    }
    if (got.verdict !== want.verdict) {
      diffs.push(`${want.name}.verdict: blood ${String(got.verdict)} ts ${String(want.verdict)}`);
    }
  }
  return diffs;
}

const copySignal = {
  id: "copy-signal",
  fixture: "fixtures/copy-signal-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = copySignalFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`copy-signal fixture malformed: ${parsed.error.message}`];
    return [
      ...parsed.data.blizz_verdict.flatMap(checkVerdictRow),
      ...parsed.data.blizz_boost.flatMap(checkBoostRow),
      ...parsed.data.follower_action.flatMap(checkFollowerRow),
    ];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = copySignalFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`copy-signal fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(copySignalRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`copy-signal blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { copySignal };
