// Generates the Blood parity fixture table for the Token-2022 mint screen
// kernels (`native/blood/token2022_kernels.blood`).
//
// Oracle: `screenToken2022Mint` in `engine/token2022-screen.ts` over raw mint
// bytes built from the compact extension-entry contract (see
// `scripts/blood/token2022-projection.ts`). The fixture stores the decoded
// entry specs plus the TS screen verdict; the parity gate rebuilds the bytes
// and re-runs the live screen on every check.
//
// Regenerate with: bun run scripts/blood/gen-token2022-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  T22_EXTENSION_KINDS,
  TOKEN2022_OWNER,
  decodeToken2022Entries,
  token2022BytesFor,
  token2022MintBytes,
  token2022Screen,
  type Token2022BytesVariant,
  type Token2022EntrySpec,
} from "./token2022-projection.js";
import { screenToken2022Mint } from "../../engine/token2022-screen.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/token2022-cases.json",
);

const CONDITIONAL_KINDS = new Set<number>([
  T22_EXTENSION_KINDS.transferFeeConfig,
  T22_EXTENSION_KINDS.defaultAccountState,
  T22_EXTENSION_KINDS.pausableConfig,
]);

const ENTRY_KINDS: ReadonlyArray<number> = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 23, 25, 26, 27, 28, 99,
  255,
];

interface EntryRow {
  readonly name: string;
  readonly kind: number;
  readonly config_unsafe: boolean;
  readonly allow_transfer_fee: boolean;
  readonly expected_rejects: boolean;
}

interface TlvRow {
  readonly name: string;
  readonly entries: ReadonlyArray<Token2022EntrySpec>;
  readonly allow_transfer_fee: boolean;
  readonly expected_rejects: boolean;
}

interface ScreenRow {
  readonly name: string;
  readonly decodable: boolean;
  readonly entries: ReadonlyArray<Token2022EntrySpec>;
  readonly allow_transfer_fee: boolean;
  readonly bytes_variant: Token2022BytesVariant;
  readonly expected_safe: boolean;
}

const entries: EntryRow[] = [];
const tlv: TlvRow[] = [];
const screen: ScreenRow[] = [];

function addEntryRow(kind: number, unsafe: boolean, allow: boolean): void {
  const built = token2022MintBytes([{ kind, config_unsafe: unsafe }]);
  const decoded = decodeToken2022Entries(built);
  const first = decoded[0];
  if (first === undefined) throw new Error(`no TLV entry decoded for kind ${kind}`);
  const result = token2022Screen([first], allow);
  if (!result.decodable) throw new Error(`entry case kind ${kind} must be decodable`);
  entries.push({
    name: `kind-${kind}-unsafe-${unsafe ? 1 : 0}-allow-${allow ? 1 : 0}`,
    kind: first.kind,
    config_unsafe: first.config_unsafe,
    allow_transfer_fee: allow,
    expected_rejects: !result.safe,
  });
}

for (const kind of ENTRY_KINDS) {
  const unsafeOptions = CONDITIONAL_KINDS.has(kind) ? [false, true] : [false];
  for (const unsafe of unsafeOptions) {
    for (const allow of [false, true]) {
      addEntryRow(kind, unsafe, allow);
    }
  }
}

function addTlvRow(name: string, specs: ReadonlyArray<Token2022EntrySpec>, allow: boolean): void {
  const built = token2022MintBytes(specs);
  const decoded = decodeToken2022Entries(built);
  const result = screenToken2022Mint({
    owner: TOKEN2022_OWNER,
    data: built,
    options: { allowTransferFeeTokens: allow },
  });
  if (!result.decodable) throw new Error(`tlv case ${name} must be decodable`);
  tlv.push({
    name: `${name}-allow-${allow ? 1 : 0}`,
    entries: decoded,
    allow_transfer_fee: allow,
    expected_rejects: !result.safe,
  });
}

const META: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.metadataPointer,
  config_unsafe: false,
};
const NAMED: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.tokenMetadata,
  config_unsafe: false,
};
const PERMANENT: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.permanentDelegate,
  config_unsafe: false,
};
const NON_TRANSFERABLE: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.nonTransferable,
  config_unsafe: false,
};
const HOOK: Token2022EntrySpec = { kind: T22_EXTENSION_KINDS.transferHook, config_unsafe: false };
const DEFAULT_FROZEN: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.defaultAccountState,
  config_unsafe: true,
};
const DEFAULT_OK: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.defaultAccountState,
  config_unsafe: false,
};
const PAUSED: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.pausableConfig,
  config_unsafe: true,
};
const PAUSABLE_OK: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.pausableConfig,
  config_unsafe: false,
};
const FEE_CHARGED: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.transferFeeConfig,
  config_unsafe: true,
};
const FEE_CLEAN: Token2022EntrySpec = {
  kind: T22_EXTENSION_KINDS.transferFeeConfig,
  config_unsafe: false,
};
const UNKNOWN_99: Token2022EntrySpec = { kind: 99, config_unsafe: false };
const CLOSABLE: Token2022EntrySpec = { kind: 3, config_unsafe: false };

const TLV_LISTS: ReadonlyArray<readonly [string, ReadonlyArray<Token2022EntrySpec>]> = [
  ["empty", []],
  ["metadata", [META]],
  ["named", [NAMED]],
  ["metadata+named", [META, NAMED]],
  ["permanent", [PERMANENT]],
  ["non-transferable", [NON_TRANSFERABLE]],
  ["transfer-hook", [HOOK]],
  ["default-frozen", [DEFAULT_FROZEN]],
  ["default-ok", [DEFAULT_OK]],
  ["paused", [PAUSED]],
  ["pausable-ok", [PAUSABLE_OK]],
  ["fee-charged", [FEE_CHARGED]],
  ["fee-clean", [FEE_CLEAN]],
  ["unknown-99", [UNKNOWN_99]],
  ["unsupported-3", [CLOSABLE]],
  ["metadata+permanent", [META, PERMANENT]],
  ["metadata+fee-charged", [META, FEE_CHARGED]],
  ["named+fee-charged", [NAMED, FEE_CHARGED]],
  ["metadata+default-frozen", [META, DEFAULT_FROZEN]],
  ["metadata+paused", [META, PAUSED]],
  ["metadata+unknown", [META, UNKNOWN_99]],
  ["benign-mix", [META, NAMED, DEFAULT_OK, PAUSABLE_OK, FEE_CLEAN]],
  ["mixed-one-bad", [META, NAMED, DEFAULT_OK, PAUSABLE_OK, HOOK]],
  ["fee-with-opt-in", [FEE_CHARGED, META]],
];

for (const [name, specs] of TLV_LISTS) {
  for (const allow of [false, true]) addTlvRow(name, specs, allow);
}

function addScreenRow(
  name: string,
  specs: ReadonlyArray<Token2022EntrySpec>,
  allow: boolean,
  variant: Token2022BytesVariant,
): void {
  const built = token2022BytesFor(specs, variant);
  const result = screenToken2022Mint({
    owner: TOKEN2022_OWNER,
    data: built,
    options: { allowTransferFeeTokens: allow },
  });
  const decoded = result.decodable ? decodeToken2022Entries(built) : [];
  screen.push({
    name: `${name}-allow-${allow ? 1 : 0}`,
    decodable: result.decodable,
    entries: decoded,
    allow_transfer_fee: allow,
    bytes_variant: variant,
    expected_safe: result.safe,
  });
}

addScreenRow("short-account", [], false, "short");
addScreenRow("short-account", [], true, "short");
addScreenRow("duplicate-extension", [], false, "duplicate");
addScreenRow("duplicate-extension", [], true, "duplicate");
addScreenRow("empty-stream", [], false, null);
addScreenRow("benign-mix", [META, NAMED], false, null);
addScreenRow("rejecting-mix", [META, PERMANENT], false, null);
addScreenRow("fee-opt-in", [FEE_CHARGED, META], true, null);
addScreenRow("fee-default", [FEE_CHARGED, META], false, null);
addScreenRow("fee-opt-in-still-rejects-other", [FEE_CHARGED, HOOK], true, null);

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ entries, tlv, screen }, null, 2)}\n`, "utf8");
process.stdout.write(
  `token2022 fixtures: ${entries.length} entries, ${tlv.length} tlv, ${screen.length} screen (${entries.length + tlv.length + screen.length} rows)\n`,
);
