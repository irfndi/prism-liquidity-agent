// Parity family: volume acceleration + LP-wallet tiering (`vol-accel-lp-tier`).
//
// Frozen contract: `scripts/blood/oracle-vol-accel-lp-tier.ts` and the
// committed fixture table under `native/blood/fixtures/`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { evaluateVolAccelLpTierOracle } from "./oracle-vol-accel-lp-tier.js";

const caseSchema = z.object({
  name: z.string(),
  min_accel_bps: z.number().int().nonnegative(),
  vol1h_known: z.boolean(),
  vol1h_micro_usd: z.number().int().nonnegative(),
  vol24h_micro_usd: z.number().int().nonnegative(),
  lp_tier_enabled: z.boolean(),
  lp_count_known: z.boolean(),
  lp_wallet_count: z.number().int().nonnegative(),
  expected_allow: z.boolean(),
  expected_size_multiplier_bps: z.number().int().nonnegative(),
  expected_reason_code: z.number().int().nonnegative(),
});

const caseFileSchema = z.object({ cases: z.array(caseSchema).min(1) });

const rowSchema = z.object({
  name: z.string(),
  allow: z.boolean(),
  size_multiplier_bps: z.number().int().nonnegative(),
  reason_code: z.number().int().nonnegative(),
});

type CaseRowOutput = z.infer<typeof rowSchema>;

function checkFixture(text: string): Diff[] {
  const parsed = caseFileSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`vol-accel-lp-tier fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const c of parsed.data.cases) {
    const want = evaluateVolAccelLpTierOracle(c);
    if (want.allow !== c.expected_allow) {
      diffs.push(
        `${c.name}.allow: TS now ${String(want.allow)}, fixture ${String(c.expected_allow)}`,
      );
    }
    if (want.sizeMultiplierBps !== c.expected_size_multiplier_bps) {
      diffs.push(
        `${c.name}.size_multiplier_bps: TS now ${want.sizeMultiplierBps}, fixture ${c.expected_size_multiplier_bps}`,
      );
    }
    if (want.reasonCode !== c.expected_reason_code) {
      diffs.push(
        `${c.name}.reason_code: TS now ${want.reasonCode}, fixture ${c.expected_reason_code}`,
      );
    }
  }
  return diffs;
}

function compare(text: string, output: string): Diff[] {
  const cases = caseFileSchema.parse(JSON.parse(text)).cases;
  const rows = z.array(rowSchema).safeParse(JSON.parse(output));
  if (!rows.success) return [`vol-accel-lp-tier blood output malformed: ${rows.error.message}`];
  if (rows.data.length !== cases.length) {
    return [`row count blood=${rows.data.length} fixture=${cases.length}`];
  }
  return cases.flatMap((c, i) => {
    const got: CaseRowOutput | undefined = rows.data[i];
    if (got?.name !== c.name) return [`${c.name}: row ${i} is ${got?.name}`];
    const want = evaluateVolAccelLpTierOracle(c);
    const diffs: Diff[] = [];
    if (got.allow !== want.allow) {
      diffs.push(`${c.name}.allow: blood ${String(got.allow)} ts ${String(want.allow)}`);
    }
    if (got.size_multiplier_bps !== want.sizeMultiplierBps) {
      diffs.push(
        `${c.name}.size_multiplier_bps: blood ${got.size_multiplier_bps} ts ${want.sizeMultiplierBps}`,
      );
    }
    if (got.reason_code !== want.reasonCode) {
      diffs.push(`${c.name}.reason_code: blood ${got.reason_code} ts ${want.reasonCode}`);
    }
    return diffs;
  });
}

const volAccelLpTier = {
  id: "vol-accel-lp-tier",
  fixture: "fixtures/vol-accel-lp-tier-cases.json",
  checkFixture,
  compare,
};

export { volAccelLpTier };
