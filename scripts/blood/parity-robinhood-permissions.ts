// Parity family: Robinhood Chain descriptor guard and transfer-restriction
// permission kernels (`robinhood-permissions`).
//
// The independent BigInt reference in `./robinhood-spec.ts` is the companion
// oracle: the parity gate re-runs it to catch a stale fixture and diffs the
// Blood binary's output against it.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  robinhoodChainIdOk,
  robinhoodDescriptorOk,
  robinhoodTransferRestrictionAllows,
} from "./robinhood-spec.js";

const u64 = z.number().int().min(0);

const descriptorCase = z.object({
  name: z.string(),
  network_code: u64,
  eip155_chain_id: u64,
  native_decimals: u64,
  stock_token_decimals: u64,
  expected_chain_id_ok: z.boolean(),
  expected_descriptor_ok: z.boolean(),
});

const permissionCase = z.object({
  name: z.string(),
  known: z.boolean(),
  paused: z.boolean(),
  frozen: z.boolean(),
  blacklisted: z.boolean(),
  whitelist_required: z.boolean(),
  whitelisted: z.boolean(),
  transfer_agent_blocked: z.boolean(),
  jurisdiction_blocked: z.boolean(),
  expected_allows: z.boolean(),
});

const fixtureSchema = z.object({
  descriptor_cases: z.array(descriptorCase).min(1),
  permission_cases: z.array(permissionCase).min(1),
});

const descriptorRow = z.object({
  family: z.literal("descriptor"),
  name: z.string(),
  chain_id_ok: z.boolean(),
  descriptor_ok: z.boolean(),
});

const permissionRow = z.object({
  family: z.literal("permission"),
  name: z.string(),
  allows: z.boolean(),
});

const row = z.discriminatedUnion("family", [descriptorRow, permissionRow]);

type DescriptorCase = z.infer<typeof descriptorCase>;
type PermissionCase = z.infer<typeof permissionCase>;
type Fixture = z.infer<typeof fixtureSchema>;
type Row = z.infer<typeof row>;

interface DescriptorExpectation {
  readonly chainIdOk: boolean;
  readonly descriptorOk: boolean;
}

function descriptorExpectation(c: DescriptorCase): DescriptorExpectation {
  const chainId = BigInt(c.eip155_chain_id);
  return {
    chainIdOk: robinhoodChainIdOk(chainId),
    descriptorOk: robinhoodDescriptorOk(
      c.network_code,
      chainId,
      c.native_decimals,
      c.stock_token_decimals,
    ),
  };
}

function permissionExpectation(c: PermissionCase): boolean {
  return robinhoodTransferRestrictionAllows({
    known: c.known,
    paused: c.paused,
    frozen: c.frozen,
    blacklisted: c.blacklisted,
    whitelistRequired: c.whitelist_required,
    whitelisted: c.whitelisted,
    transferAgentBlocked: c.transfer_agent_blocked,
    jurisdictionBlocked: c.jurisdiction_blocked,
  });
}

function checkFixtureText(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`robinhood-permissions fixture malformed: ${parsed.error.message}`];
  const diffs: Diff[] = [];
  for (const c of parsed.data.descriptor_cases) {
    const want = descriptorExpectation(c);
    if (want.chainIdOk !== c.expected_chain_id_ok) {
      diffs.push(
        `${c.name}.expected_chain_id_ok: spec now ${want.chainIdOk}, fixture ${c.expected_chain_id_ok}`,
      );
    }
    if (want.descriptorOk !== c.expected_descriptor_ok) {
      diffs.push(
        `${c.name}.expected_descriptor_ok: spec now ${want.descriptorOk}, fixture ${c.expected_descriptor_ok}`,
      );
    }
  }
  for (const c of parsed.data.permission_cases) {
    const want = permissionExpectation(c);
    if (want !== c.expected_allows) {
      diffs.push(`${c.name}.expected_allows: spec now ${want}, fixture ${c.expected_allows}`);
    }
  }
  return diffs;
}

function compareRows(f: Fixture, rows: ReadonlyArray<Row>): Diff[] {
  const total = f.descriptor_cases.length + f.permission_cases.length;
  if (rows.length !== total) return [`row count blood=${rows.length} fixture=${total}`];
  const diffs: Diff[] = [];
  f.descriptor_cases.forEach((c, index) => {
    const got = rows[index];
    if (got === undefined || got.family !== "descriptor" || got.name !== c.name) {
      diffs.push(`${c.name}: descriptor row ${index} is ${got?.family}/${got?.name}`);
      return;
    }
    const want = descriptorExpectation(c);
    if (got.chain_id_ok !== want.chainIdOk) {
      diffs.push(
        `${c.name}.chain_id_ok: blood ${String(got.chain_id_ok)} spec ${String(want.chainIdOk)}`,
      );
    }
    if (got.descriptor_ok !== want.descriptorOk) {
      diffs.push(
        `${c.name}.descriptor_ok: blood ${String(got.descriptor_ok)} spec ${String(want.descriptorOk)}`,
      );
    }
  });
  const offset = f.descriptor_cases.length;
  f.permission_cases.forEach((c, index) => {
    const got = rows[offset + index];
    if (got === undefined || got.family !== "permission" || got.name !== c.name) {
      diffs.push(`${c.name}: permission row ${offset + index} is ${got?.family}/${got?.name}`);
      return;
    }
    const want = permissionExpectation(c);
    if (got.allows !== want) {
      diffs.push(`${c.name}.allows: blood ${String(got.allows)} spec ${String(want)}`);
    }
  });
  return diffs;
}

const robinhoodPermissions = {
  id: "robinhood-permissions",
  fixture: "fixtures/robinhood-permissions-cases.json",
  checkFixture(text: string): Diff[] {
    return checkFixtureText(text);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = fixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success)
      return [`robinhood-permissions fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(row).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`robinhood-permissions blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareRows(parsed.data, rowsParsed.data);
  },
};

export { robinhoodPermissions };
