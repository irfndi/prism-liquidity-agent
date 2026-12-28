// Parity family: version-policy ENTER-gate kernels.
//
// TS oracles are `versionPolicyBlocksAction` and `evaluateVersionPolicy` in
// `engine/version-policy.ts`; fixtures come from
// `scripts/blood/gen-version-policy-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  evaluateVersionPolicy,
  versionPolicyBlocksAction,
  type EvaluateVersionPolicyInput,
} from "../../engine/version-policy.js";

const NOW = 2_000_000_000_000;

const actionCase = z.object({
  name: z.string(),
  action: z.string(),
  action_code: z.number().int().min(0),
  blocks_enter: z.boolean(),
  expected_blocked: z.boolean(),
});

const stateCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  override_flag: z.boolean(),
  valid: z.boolean(),
  fresh: z.boolean(),
  verified: z.boolean(),
  in_grace: z.boolean(),
  version_below: z.boolean(),
  expected_blocks_enter: z.boolean(),
});

const versionPolicyFixture = z.object({
  blocks_action: z.array(actionCase).min(1),
  blocks_enter: z.array(stateCase).min(1),
});

const versionPolicyRow = z.object({
  family: z.enum(["blocks_action", "blocks_enter"]),
  name: z.string(),
  verdict: z.boolean(),
});

type ActionCase = z.infer<typeof actionCase>;
type StateCase = z.infer<typeof stateCase>;
type VersionPolicyFixture = z.infer<typeof versionPolicyFixture>;
type VersionPolicyRow = z.infer<typeof versionPolicyRow>;

function policyFor(inGrace: boolean): string {
  return JSON.stringify({
    schemaVersion: 1,
    channel: "stable",
    minSupported: "2.0.0",
    recommended: "2.1.0",
    graceDays: inGrace ? 1 : 0,
    publishedAt: new Date(NOW - 1_000).toISOString(),
  });
}

function evaluationInput(c: StateCase): EvaluateVersionPolicyInput {
  return {
    currentVersion: c.version_below ? "1.0.0" : "2.0.0",
    nowMs: NOW,
    enabled: c.enabled,
    override: c.override_flag,
    raw: c.valid ? policyFor(c.in_grace) : "{not-valid-json",
    signature: null,
    cachedAtMs: c.fresh ? NOW : NOW - 300_000_000,
    firstObservedAtMs: NOW,
    cacheMaxAgeMs: 259_200_000,
    requireSignature: !c.verified,
    publicKeyPem: "",
    forceHalt: null,
  };
}

function expectAction(c: ActionCase): boolean {
  return versionPolicyBlocksAction(c.action, { blocksEnter: c.blocks_enter });
}

function expectState(c: StateCase): boolean {
  return evaluateVersionPolicy(evaluationInput(c)).blocksEnter;
}

function checkActionRow(c: ActionCase): Diff[] {
  const want = expectAction(c);
  if (want !== c.expected_blocked) {
    return [`${c.name}.expected_blocked: TS now ${want}, fixture ${c.expected_blocked}`];
  }
  return [];
}

function checkStateRow(c: StateCase): Diff[] {
  const want = expectState(c);
  if (want !== c.expected_blocks_enter) {
    return [`${c.name}.expected_blocks_enter: TS now ${want}, fixture ${c.expected_blocks_enter}`];
  }
  return [];
}

function compareRows(f: VersionPolicyFixture, rows: ReadonlyArray<VersionPolicyRow>): Diff[] {
  const expected: VersionPolicyRow[] = [
    ...f.blocks_action.map((c) => ({
      family: "blocks_action" as const,
      name: c.name,
      verdict: c.expected_blocked,
    })),
    ...f.blocks_enter.map((c) => ({
      family: "blocks_enter" as const,
      name: c.name,
      verdict: c.expected_blocks_enter,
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
      diffs.push(`${want.name}.verdict: blood ${got.verdict} ts ${want.verdict}`);
    }
  }
  return diffs;
}

const versionPolicy = {
  id: "version-policy",
  fixture: "fixtures/version-policy-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = versionPolicyFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`version-policy fixture malformed: ${parsed.error.message}`];
    return [
      ...parsed.data.blocks_action.flatMap(checkActionRow),
      ...parsed.data.blocks_enter.flatMap(checkStateRow),
    ];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = versionPolicyFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`version-policy fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(versionPolicyRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`version-policy blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { versionPolicy };
