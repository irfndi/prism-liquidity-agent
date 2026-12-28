// Parity family: transaction priority-fee kernels.
//
// TS oracle is `cappedPriorityFeeMicroLamports` in `engine/tx-priority.ts`; the
// paired worst-case lamports are the exact BigInt floor
// `floor(computeUnitLimit * price / 1e6)` from the same module's contract.
// Fixtures come from `scripts/blood/gen-tx-priority-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { cappedPriorityFeeMicroLamports } from "../../engine/tx-priority.js";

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

interface Expectation {
  readonly micro: number;
  readonly lamports: number;
}

function expectRow(c: PriorityCase): Expectation {
  const micro = Number(
    cappedPriorityFeeMicroLamports({
      computeUnitLimit: c.cu_limit,
      maxFeeLamports: c.max_fee,
      microLamports: c.requested,
    }),
  );
  const lamports = Number((BigInt(c.cu_limit) * BigInt(micro)) / 1_000_000n);
  return { micro, lamports };
}

function checkRow(c: PriorityCase): Diff[] {
  const want = expectRow(c);
  const diffs: Diff[] = [];
  if (want.micro !== c.expected_micro_lamports) {
    diffs.push(
      `${c.name}.expected_micro_lamports: TS now ${want.micro}, fixture ${c.expected_micro_lamports}`,
    );
  }
  if (want.lamports !== c.expected_lamports) {
    diffs.push(
      `${c.name}.expected_lamports: TS now ${want.lamports}, fixture ${c.expected_lamports}`,
    );
  }
  if (want.micro > c.requested) {
    diffs.push(`${c.name}.cap: clamped ${want.micro} exceeds requested ${c.requested}`);
  }
  if (want.lamports > c.max_fee) {
    diffs.push(`${c.name}.cap: lamports ${want.lamports} exceeds max_fee ${c.max_fee}`);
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
    const want = expectRow(c);
    if (got.micro_lamports !== want.micro) {
      diffs.push(`${c.name}.micro_lamports: blood ${got.micro_lamports} ts ${want.micro}`);
    }
    if (got.lamports !== want.lamports) {
      diffs.push(`${c.name}.lamports: blood ${got.lamports} ts ${want.lamports}`);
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
