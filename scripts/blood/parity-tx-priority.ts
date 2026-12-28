// Parity family: transaction priority-fee kernels.
//
// The `tx-priority` family is Blood-primary and the TypeScript twin
// `cappedPriorityFeeMicroLamports` was retired (Phase 4 batch 12): the
// committed fixture's expected values are the frozen oracle. `checkFixture`
// validates the fixture invariants (the paired worst-case lamport fee and the
// hard cap), and `compare` diffs Blood against the committed expected rows.
// Fixtures come from `scripts/blood/gen-tx-priority-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";

const priorityCase = z.object({
  name: z.string(),
  cu_limit: z.number().int().min(0),
  max_fee: z.number().int().min(0),
  requested: z.number().int().min(0),
  expected_micro_lamports: z.number().int().min(0),
  expected_lamports: z.number().int().min(0),
});

const txPriorityFixture = z.object({ cases: z.array(priorityCase).min(1) });

const txPriorityRow = z.object({
  name: z.string(),
  micro_lamports: z.number().int().min(0),
  lamports: z.number().int().min(0),
});

type PriorityCase = z.infer<typeof priorityCase>;
type TxPriorityFixture = z.infer<typeof txPriorityFixture>;
type TxPriorityRow = z.infer<typeof txPriorityRow>;

function checkRow(c: PriorityCase): Diff[] {
  const diffs: Diff[] = [];
  const lamports = Number((BigInt(c.cu_limit) * BigInt(c.expected_micro_lamports)) / 1_000_000n);
  if (lamports !== c.expected_lamports) {
    diffs.push(`${c.name}.expected_lamports: fixture ${c.expected_lamports}, derived ${lamports}`);
  }
  if (c.expected_micro_lamports > c.requested) {
    diffs.push(
      `${c.name}.cap: clamped ${c.expected_micro_lamports} exceeds requested ${c.requested}`,
    );
  }
  if (c.expected_lamports > c.max_fee) {
    diffs.push(`${c.name}.cap: lamports ${c.expected_lamports} exceeds max_fee ${c.max_fee}`);
  }
  return diffs;
}

function compareRows(f: TxPriorityFixture, rows: ReadonlyArray<TxPriorityRow>): Diff[] {
  if (rows.length !== f.cases.length) {
    return [`row count blood=${rows.length} fixture=${f.cases.length}`];
  }
  const diffs: Diff[] = [];
  for (let index = 0; index < f.cases.length; index += 1) {
    const c = f.cases[index]!;
    const got = rows[index];
    if (got === undefined || got.name !== c.name) {
      diffs.push(`${c.name}: row ${index} is ${got?.name}`);
      continue;
    }
    if (got.micro_lamports !== c.expected_micro_lamports) {
      diffs.push(
        `${c.name}.micro_lamports: blood ${got.micro_lamports} fixture ${c.expected_micro_lamports}`,
      );
    }
    if (got.lamports !== c.expected_lamports) {
      diffs.push(`${c.name}.lamports: blood ${got.lamports} fixture ${c.expected_lamports}`);
    }
  }
  return diffs;
}

const txPriority = {
  id: "tx-priority",
  fixture: "fixtures/tx-priority-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = txPriorityFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`tx-priority fixture malformed: ${parsed.error.message}`];
    return parsed.data.cases.flatMap(checkRow);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = txPriorityFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`tx-priority fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(txPriorityRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`tx-priority blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { txPriority };
