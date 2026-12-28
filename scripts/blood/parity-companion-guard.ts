// Parity family: W16 companion command-guard integer kernels.
//
// Frozen TS oracle is `evaluateCompanionCommandGuard` in
// `scripts/blood/oracle-companion-guard.ts` (with the bot-facing
// `authorizeCompanionCommand` re-checked) via the shared projection in
// `scripts/blood/companion-guard-projection.ts`; fixtures come from
// `scripts/blood/gen-companion-guard-fixtures.ts`. The production twin was
// retired in Phase 4 batch 13 when the family went Blood primary.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  COMPANION_GUARD_VERDICT_CODES,
  type CompanionGuardVerdict,
} from "../../engine/companion-guard.js";
import {
  authorizeKnownCommandRow,
  companionGuardExpectation,
  projectCompanionGuardRow,
} from "./companion-guard-projection.js";

const verdictNames = [
  "allowed-read",
  "allowed-mutation",
  "confirmation-required",
  "unallowlisted-chat",
  "mutations-disabled",
  "sensitive-key-blocked",
  "confirmation-expired",
  "unknown-command",
] as const satisfies ReadonlyArray<CompanionGuardVerdict>;

const guardCase = z.object({
  name: z.string(),
  chat_id: z.string(),
  allowlisted_chat_ids: z.array(z.string()),
  command: z.string().nullable(),
  command_code_override: z.number().int().nullable(),
  mutations_enabled: z.boolean(),
  config_key: z.string().nullable(),
  confirmed: z.boolean(),
  now_ms: z.number().int(),
  expires_at_ms: z.number().int(),
  ttl_ms: z.number().int(),
  chat_allowlisted: z.boolean(),
  command_code: z.number().int().nonnegative(),
  sensitive_key: z.boolean(),
  expected_verdict: z.enum(verdictNames),
  expected_code: z.number().int().min(0).max(7),
});

const guardFixture = z.object({ cases: z.array(guardCase).min(1) });

const guardRow = z.object({
  name: z.string(),
  verdict: z.number().int().min(0).max(7),
});

type GuardCase = z.infer<typeof guardCase>;
type GuardFixture = z.infer<typeof guardFixture>;
type GuardRow = z.infer<typeof guardRow>;

function checkRow(c: GuardCase): Diff[] {
  const projection = projectCompanionGuardRow(c);
  const want = companionGuardExpectation(c);
  const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["chat_allowlisted", projection.chatAllowlisted, c.chat_allowlisted],
    ["command_code", projection.commandCode, c.command_code],
    ["sensitive_key", projection.sensitiveKey, c.sensitive_key],
    ["expected_verdict", want.verdict, c.expected_verdict],
    ["expected_code", want.code, c.expected_code],
  ];
  const diffs = checks
    .filter(([, now, stored]) => now !== stored)
    .map(
      ([field, now, stored]) =>
        `${c.name}.${field}: TS now ${String(now)}, fixture ${String(stored)}`,
    );
  // The bot-facing path must agree with the kernel projection for known commands.
  const viaApi = authorizeKnownCommandRow(c);
  if (viaApi !== null && viaApi.code !== want.code) {
    diffs.push(`${c.name}.authorize: TS now ${viaApi.code}, kernel ${want.code}`);
  }
  const verdictCode = COMPANION_GUARD_VERDICT_CODES[want.verdict];
  if (verdictCode !== want.code) {
    diffs.push(
      `${c.name}.codeTable: verdict ${want.verdict} => ${verdictCode}, expected ${want.code}`,
    );
  }
  return diffs;
}

function compareRows(f: GuardFixture, rows: ReadonlyArray<GuardRow>): Diff[] {
  if (rows.length !== f.cases.length) {
    return [`row count blood=${rows.length} fixture=${f.cases.length}`];
  }
  const diffs: Diff[] = [];
  for (let i = 0; i < f.cases.length; i += 1) {
    const c = f.cases[i]!;
    const got: GuardRow | undefined = rows[i];
    if (got === undefined || got.name !== c.name) {
      diffs.push(`${c.name}: row ${i} is ${got?.name}`);
      continue;
    }
    const want = companionGuardExpectation(c);
    if (got.verdict !== want.code) {
      diffs.push(`${c.name}.verdict: blood ${got.verdict} ts ${want.code}`);
    }
  }
  return diffs;
}

const companionGuard = {
  id: "companion-guard",
  fixture: "fixtures/companion-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = guardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`companion-guard fixture malformed: ${parsed.error.message}`];
    return parsed.data.cases.flatMap(checkRow);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = guardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`companion-guard fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(guardRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`companion-guard blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { companionGuard };
