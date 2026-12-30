// Parity family: AX-CAP derived capital policy integer kernel
// (`native/blood/capital_policy_kernels.blood`).
//
// Three oracles checked over the same committed fixture table:
// - TS oracle: `deriveCapitalPolicyInteger` in `engine/capital-policy-integer.ts`
//   (every fixture row is recomputed on each gate run — stale fixtures fail)
// - Lean twin: `prism-kernels derive_capital_policy` when the Lean binary is
//   available (skipped — not failed — when it is absent, matching the Lean
//   harness; the Lean parity test pins the same vectors with
//   LEAN_PARITY_REQUIRED=1)
// - Blood output from the `capital-policy` family
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expectedOfOracleRow,
  expectedOfRow,
  type CapitalPolicyFixtureRow,
  type CapitalPolicyOracleRow,
} from "./oracle-capital-policy.js";

const int = z.number().int();

const fixtureRowSchema = z.object({
  name: z.string(),
  enabled: z.boolean(),
  equity_micro: int,
  per_position_bps: int,
  deployed_bps: int,
  static_max_positions: int,
  static_ceiling_micro: int,
  fixed_overhead_micro: int,
  overhead_multiple_bps: int,
  prep_slippage_bps: int,
  overhead_known: z.boolean(),
  static_min_ticket_floor_micro: int,
  expected_status: int,
  expected_binding: int,
  expected_refusal: int,
  expected_min_ticket_floor_micro: int,
  expected_ticket_micro: int,
  expected_deployed_ceiling_micro: int,
  expected_max_positions: int,
});

const oracleRowSchema = z.object({
  name: z.string(),
  status: int,
  binding: int,
  refusal: int,
  min_ticket_floor_micro: int,
  ticket_micro: int,
  deployed_ceiling_micro: int,
  max_positions: int,
});

const fixtureSchema = z.object({ cases: z.array(fixtureRowSchema).min(1) });

const LAKE_EXE = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/lean/.lake/build/bin/prism-kernels",
);

let resolvedLeanBin: string | undefined | null = null;

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveLeanBin(): string | undefined {
  if (resolvedLeanBin !== null) return resolvedLeanBin;
  const explicit = process.env.LEAN_BIN;
  if (explicit !== undefined) {
    resolvedLeanBin = existsSync(explicit) ? explicit : undefined;
    return resolvedLeanBin;
  }
  resolvedLeanBin = existsSync(LAKE_EXE) ? LAKE_EXE : onPath("prism-kernels");
  return resolvedLeanBin;
}

function leanCallArgs(row: CapitalPolicyFixtureRow): string[] {
  return [
    row.enabled ? "true" : "false",
    `${row.equity_micro}`,
    `${row.per_position_bps}`,
    `${row.deployed_bps}`,
    `${row.static_max_positions}`,
    `${row.static_ceiling_micro}`,
    `${row.fixed_overhead_micro}`,
    `${row.overhead_multiple_bps}`,
    `${row.prep_slippage_bps}`,
    row.overhead_known ? "true" : "false",
    `${row.static_min_ticket_floor_micro}`,
  ];
}

/** Lean probe output: `status|binding|floor|ticket|deployed|maxPositions`. */
function leanDiffs(row: CapitalPolicyFixtureRow): Diff[] {
  const leanBin = resolveLeanBin();
  if (leanBin === undefined) return [];
  const text = execFileSync(leanBin, ["derive_capital_policy", ...leanCallArgs(row)], {
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  const parts = text.split("|");
  if (parts.length !== 6) return [`${row.name}: unexpected Lean output ${parts.join("|")}`];
  const want = expectedOfRow(row);
  const got = {
    status: Number(parts[0]),
    binding: Number(parts[1]),
    floor: Number(parts[2]),
    ticket: Number(parts[3]),
    deployed: Number(parts[4]),
    maxPositions: Number(parts[5]),
  };
  const diffs: Diff[] = [];
  if (got.status !== want.status)
    diffs.push(`${row.name}: lean status ${got.status} ts ${want.status}`);
  if (got.binding !== want.binding)
    diffs.push(`${row.name}: lean binding ${got.binding} ts ${want.binding}`);
  if (got.floor !== want.minTicketFloorMicro)
    diffs.push(`${row.name}: lean floor ${got.floor} ts ${want.minTicketFloorMicro}`);
  if (got.ticket !== want.ticketMicro)
    diffs.push(`${row.name}: lean ticket ${got.ticket} ts ${want.ticketMicro}`);
  if (got.deployed !== want.deployedCeilingMicro)
    diffs.push(`${row.name}: lean deployed ${got.deployed} ts ${want.deployedCeilingMicro}`);
  if (got.maxPositions !== want.maxPositions)
    diffs.push(`${row.name}: lean maxPositions ${got.maxPositions} ts ${want.maxPositions}`);
  return diffs;
}

function checkFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`capital-policy fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const row of parsed.data.cases) {
    const want = expectedOfRow(row);
    const stored = {
      status: row.expected_status,
      binding: row.expected_binding,
      refusal: row.expected_refusal,
      minTicketFloorMicro: row.expected_min_ticket_floor_micro,
      ticketMicro: row.expected_ticket_micro,
      deployedCeilingMicro: row.expected_deployed_ceiling_micro,
      maxPositions: row.expected_max_positions,
    };
    const expected: ReadonlyArray<readonly [string, number, number]> = [
      ["status", want.status, stored.status],
      ["binding", want.binding, stored.binding],
      ["refusal", want.refusal, stored.refusal],
      ["minTicketFloorMicro", want.minTicketFloorMicro, stored.minTicketFloorMicro],
      ["ticketMicro", want.ticketMicro, stored.ticketMicro],
      ["deployedCeilingMicro", want.deployedCeilingMicro, stored.deployedCeilingMicro],
      ["maxPositions", want.maxPositions, stored.maxPositions],
    ];
    for (const [key, computed, committed] of expected) {
      if (computed !== committed) {
        diffs.push(`${row.name}.${key}: TS now ${computed}, fixture ${committed}`);
      }
    }
    diffs.push(...leanDiffs(row));
  }
  return diffs;
}

function compare(text: string, output: string): Diff[] {
  const fixture = fixtureSchema.safeParse(JSON.parse(text));
  if (!fixture.success) return [`capital-policy fixture malformed: ${fixture.error.message}`];
  const rows = z.array(oracleRowSchema).safeParse(JSON.parse(output));
  if (!rows.success) return [`capital-policy blood output malformed: ${rows.error.message}`];
  if (rows.data.length !== fixture.data.cases.length) {
    return [`row count blood=${rows.data.length} fixture=${fixture.data.cases.length}`];
  }
  return fixture.data.cases.flatMap((row, index) => {
    const got: CapitalPolicyOracleRow | undefined = rows.data[index];
    if (got?.name !== row.name) return [`${row.name}: row ${index} is ${got?.name}`];
    const want = expectedOfRow(row);
    const gotExpected = expectedOfOracleRow(got);
    const diffs: Diff[] = [];
    const fields: ReadonlyArray<readonly [string, number, number]> = [
      ["status", gotExpected.status, want.status],
      ["binding", gotExpected.binding, want.binding],
      ["refusal", gotExpected.refusal, want.refusal],
      ["minTicketFloorMicro", gotExpected.minTicketFloorMicro, want.minTicketFloorMicro],
      ["ticketMicro", gotExpected.ticketMicro, want.ticketMicro],
      ["deployedCeilingMicro", gotExpected.deployedCeilingMicro, want.deployedCeilingMicro],
      ["maxPositions", gotExpected.maxPositions, want.maxPositions],
    ];
    for (const [key, blood, ts] of fields) {
      if (blood !== ts) diffs.push(`${row.name}.${key}: blood ${blood} ts ${ts}`);
    }
    return diffs;
  });
}

export const capitalPolicy = {
  id: "capital-policy",
  fixture: "fixtures/capital-policy-cases.json",
  checkFixture,
  compare,
};
