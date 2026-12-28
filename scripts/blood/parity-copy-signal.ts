// Parity family: copy-signal follower policy kernels.
//
// Expected columns come from the frozen fixture-authoring copy
// (`scripts/blood/oracle-copy-signal.ts`); the production TypeScript mirrors
// were retired when the family became Blood primary (Phase 4 batch 19). The
// committed fixture table (`fixtures/copy-signal-cases.json`) is the contract.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  blizzBoostIncludedOracle,
  followerActionCodeOracle,
  isBlizzDisqualifiedOracle,
  type CopySignalVerdictCode,
} from "./oracle-copy-signal.js";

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

function probeVerdict(code: number): CopySignalVerdictCode | null | undefined {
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

function expectVerdict(c: VerdictCase): boolean {
  return isBlizzDisqualifiedOracle(probeVerdict(c.code));
}

function expectBoost(c: BoostCase): boolean {
  return blizzBoostIncludedOracle(c.allowlisted, probeVerdict(c.code));
}

function expectFollower(c: FollowerCase): number {
  return followerActionCodeOracle(c.local_exit, c.valid_signal, c.creator_action);
}

function checkVerdictRow(c: VerdictCase): Diff[] {
  const want = expectVerdict(c);
  if (want !== c.expected_disqualifies) {
    return [
      `${c.name}.expected_disqualifies: oracle now ${want}, fixture ${c.expected_disqualifies}`,
    ];
  }
  return [];
}

function checkBoostRow(c: BoostCase): Diff[] {
  const want = expectBoost(c);
  if (want !== c.expected_included) {
    return [`${c.name}.expected_included: oracle now ${want}, fixture ${c.expected_included}`];
  }
  return [];
}

function checkFollowerRow(c: FollowerCase): Diff[] {
  const want = expectFollower(c);
  if (want !== c.expected_action_code) {
    return [
      `${c.name}.expected_action_code: oracle now ${want}, fixture ${c.expected_action_code}`,
    ];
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
      diffs.push(
        `${want.name}.verdict: blood ${String(got.verdict)} fixture ${String(want.verdict)}`,
      );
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
