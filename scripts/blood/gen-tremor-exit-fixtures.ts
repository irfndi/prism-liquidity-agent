// Frozen Blood parity fixture table for the repeated-tremor bounce-exit
// kernels (`native/blood/tremor_exit_kernels.blood`).
//
// The TypeScript `evaluateTremorStep` oracle was retired in Phase 4 batch 7.
// `native/blood/fixtures/tremor-exit-cases.json` expected values are the
// frozen oracle; this script only re-validates the raw-float → integer-bps
// config projection (and case uniqueness) and rewrites the fixture in place.
// `scripts/blood/parity-tremor-exit.ts` pins Blood output against the frozen
// expectations.
//
// Run with: bun run scripts/blood/gen-tremor-exit-fixtures.ts

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DISABLED_TREMOR_CONFIG,
  TREMOR_WINDOW_MS,
  normalizeTremorConfig,
  type TremorCaseRow,
} from "./tremor-exit-projection.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/tremor-exit-cases.json",
);

// SAFETY: the committed fixture is generated and checked by this script and
// `parity-tremor-exit.ts`; its case objects carry every TremorCaseRow field.
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as {
  readonly cases: ReadonlyArray<TremorCaseRow>;
};

const names = new Set<string>();
for (const row of fixture.cases) {
  if (names.has(row.name)) {
    throw new Error(`tremor-exit fixture has duplicate case name ${row.name}`);
  }
  names.add(row.name);
  const normalized = normalizeTremorConfig({
    minDrops: row.min_drops_raw,
    dropPct: row.drop_pct,
    bouncePct: row.bounce_pct,
  });
  const config = normalized ?? DISABLED_TREMOR_CONFIG;
  const valid = normalized !== null && row.invalid_input === "none";
  const checks: ReadonlyArray<readonly [string, unknown, unknown]> = [
    ["window_ms", TREMOR_WINDOW_MS, row.window_ms],
    ["valid", valid, row.valid],
    ["min_drops", config.min_drops, row.min_drops],
    ["drop_bps", config.drop_bps, row.drop_bps],
    ["severe_drop_bps", config.severe_drop_bps, row.severe_drop_bps],
    ["rearm_bps", config.rearm_bps, row.rearm_bps],
    ["bounce_exit_bps", config.bounce_exit_bps, row.bounce_exit_bps],
    ["rebreak_bps", config.rebreak_bps, row.rebreak_bps],
  ];
  for (const [field, current, stored] of checks) {
    if (current !== stored) {
      throw new Error(
        `tremor-exit projection drifted for ${row.name}.${field}: now ${String(current)}, fixture ${String(stored)}`,
      );
    }
  }
}

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
process.stderr.write(`tremor-exit fixture: ${fixture.cases.length} rows (frozen expectations)\n`);
