// Parity family: Token-2022 mint safety screen kernels.
//
// TS oracle is the live `screenToken2022Mint` path in
// `engine/token2022-screen.ts`, driven through the shared raw-mint projection
// in `scripts/blood/token2022-projection.ts`; fixtures come from
// `scripts/blood/gen-token2022-fixtures.ts`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  decodeToken2022Entries,
  sameEntries,
  token2022BytesFor,
  token2022Screen,
  type Token2022BytesVariant,
  type Token2022EntrySpec,
} from "./token2022-projection.js";

const entrySpec = z.object({
  kind: z.number().int().min(0).max(65_535),
  config_unsafe: z.boolean(),
});

const entryCase = z.object({
  name: z.string(),
  kind: z.number().int().min(0).max(65_535),
  config_unsafe: z.boolean(),
  allow_transfer_fee: z.boolean(),
  expected_rejects: z.boolean(),
});

const tlvCase = z.object({
  name: z.string(),
  entries: z.array(entrySpec),
  allow_transfer_fee: z.boolean(),
  expected_rejects: z.boolean(),
});

const screenCase = z.object({
  name: z.string(),
  decodable: z.boolean(),
  entries: z.array(entrySpec),
  allow_transfer_fee: z.boolean(),
  bytes_variant: z.enum(["short", "duplicate"]).nullable(),
  expected_safe: z.boolean(),
});

const token2022Fixture = z.object({
  entries: z.array(entryCase).min(1),
  tlv: z.array(tlvCase).min(1),
  screen: z.array(screenCase).min(1),
});

const token2022Row = z.object({
  family: z.enum(["entry", "tlv", "screen"]),
  name: z.string(),
  verdict: z.boolean(),
});

type EntryCase = z.infer<typeof entryCase>;
type TlvCase = z.infer<typeof tlvCase>;
type ScreenCase = z.infer<typeof screenCase>;
type Token2022Fixture = z.infer<typeof token2022Fixture>;
type Token2022Row = z.infer<typeof token2022Row>;

function checkEntryRow(c: EntryCase): Diff[] {
  const specs: Token2022EntrySpec[] = [{ kind: c.kind, config_unsafe: c.config_unsafe }];
  const built = token2022BytesFor(specs, null);
  const decoded = decodeToken2022Entries(built);
  const diffs: Diff[] = [];
  if (!sameEntries(decoded, specs)) {
    diffs.push(
      `${c.name}.entries: decoded ${JSON.stringify(decoded)} != fixture ${JSON.stringify(specs)}`,
    );
  }
  const result = token2022Screen(decoded, c.allow_transfer_fee);
  if (!result.decodable) {
    diffs.push(`${c.name}.decodable: TS says undecodable`);
  }
  const expected = !result.safe;
  if (expected !== c.expected_rejects) {
    diffs.push(`${c.name}.expected_rejects: TS now ${expected}, fixture ${c.expected_rejects}`);
  }
  return diffs;
}

function checkTlvRow(c: TlvCase): Diff[] {
  const specs: Token2022EntrySpec[] = c.entries.map((entry) => ({ ...entry }));
  const built = token2022BytesFor(specs, null);
  const decoded = decodeToken2022Entries(built);
  const diffs: Diff[] = [];
  if (!sameEntries(decoded, specs)) {
    diffs.push(
      `${c.name}.entries: decoded ${JSON.stringify(decoded)} != fixture ${JSON.stringify(specs)}`,
    );
  }
  const result = token2022Screen(decoded, c.allow_transfer_fee);
  if (!result.decodable) {
    diffs.push(`${c.name}.decodable: TS says undecodable`);
  }
  const expected = !result.safe;
  if (expected !== c.expected_rejects) {
    diffs.push(`${c.name}.expected_rejects: TS now ${expected}, fixture ${c.expected_rejects}`);
  }
  return diffs;
}

function checkScreenRow(c: ScreenCase): Diff[] {
  const specs: Token2022EntrySpec[] = c.entries.map((entry) => ({ ...entry }));
  const variant: Token2022BytesVariant = c.bytes_variant;
  const built = token2022BytesFor(specs, variant);
  const result = token2022Screen(specs, c.allow_transfer_fee, variant);
  const diffs: Diff[] = [];
  if (result.decodable !== c.decodable) {
    diffs.push(`${c.name}.decodable: TS now ${result.decodable}, fixture ${c.decodable}`);
  }
  if (variant === null) {
    const decoded = decodeToken2022Entries(built);
    if (!sameEntries(decoded, specs)) {
      diffs.push(
        `${c.name}.entries: decoded ${JSON.stringify(decoded)} != fixture ${JSON.stringify(specs)}`,
      );
    }
  }
  if (result.safe !== c.expected_safe) {
    diffs.push(`${c.name}.expected_safe: TS now ${result.safe}, fixture ${c.expected_safe}`);
  }
  return diffs;
}

function compareRows(f: Token2022Fixture, rows: ReadonlyArray<Token2022Row>): Diff[] {
  const expected: Token2022Row[] = [
    ...f.entries.map((c) => ({
      family: "entry" as const,
      name: c.name,
      verdict: c.expected_rejects,
    })),
    ...f.tlv.map((c) => ({ family: "tlv" as const, name: c.name, verdict: c.expected_rejects })),
    ...f.screen.map((c) => ({ family: "screen" as const, name: c.name, verdict: c.expected_safe })),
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

const token2022 = {
  id: "token2022",
  fixture: "fixtures/token2022-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = token2022Fixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`token2022 fixture malformed: ${parsed.error.message}`];
    return [
      ...parsed.data.entries.flatMap(checkEntryRow),
      ...parsed.data.tlv.flatMap(checkTlvRow),
      ...parsed.data.screen.flatMap(checkScreenRow),
    ];
  },
  compare(text: string, output: string): Diff[] {
    const parsed = token2022Fixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`token2022 fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(token2022Row).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`token2022 blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { token2022 };
