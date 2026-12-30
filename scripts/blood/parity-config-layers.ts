// Parity family: config-loader layer normalization prototype
// (`native/blood/config_layers.blood`).
//
// Expected documents come from the real TS loader functions through
// `scripts/blood/oracle-config-layers.ts`; the fixture is
// `native/blood/fixtures/config-layers-cases.json`. Every expected document is
// recomputed on each gate run (staleness check), then the Blood output is
// compared against it byte-for-byte after canonical key-ordering normalization.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  canonicalDocument,
  normalizeConfigLayers,
  type ConfigLayersCase,
  type ConfigLayersDoc,
  type ConfigLayersShadowedMap,
  type ConfigLayersStringMap,
} from "./oracle-config-layers.js";

const stringMap = z.record(z.string(), z.string());
const shadowedMap = z.record(z.string(), z.array(z.string()));

const docSchema = z.object({
  name: z.string(),
  toml: stringMap,
  admitted: stringMap,
  dotenv: stringMap,
  effective: stringMap,
  sources: stringMap,
  shadowed: shadowedMap,
  warnings: z.array(z.string()),
  toml_parse_error: z.boolean(),
});

const fixtureRow = z.object({
  name: z.string(),
  config_toml: z.string().nullable(),
  dotenv: z.string().nullable(),
  env: z.array(z.object({ key: z.string(), value: z.string() })),
  expected: docSchema,
});

type FixtureRow = z.infer<typeof fixtureRow>;
type Doc = z.infer<typeof docSchema>;

const fixtureSchema = z.object({ cases: z.array(fixtureRow).min(1) });
const outputSchema = z.object({ cases: z.array(docSchema) });

function toCase(row: FixtureRow): ConfigLayersCase {
  return {
    name: row.name,
    config_toml: row.config_toml,
    dotenv: row.dotenv,
    env: row.env,
  };
}

function asDoc(doc: Doc | ConfigLayersDoc): ConfigLayersDoc {
  return {
    name: doc.name,
    toml: doc.toml,
    admitted: doc.admitted,
    dotenv: doc.dotenv,
    effective: doc.effective,
    sources: doc.sources,
    shadowed: doc.shadowed,
    warnings: doc.warnings,
    toml_parse_error: doc.toml_parse_error,
  };
}

function checkFixtureText(rows: ReadonlyArray<FixtureRow>): Diff[] {
  const stale: Diff[] = [];
  for (const row of rows) {
    const want = normalizeConfigLayers(toCase(row));
    if (canonicalDocument(want) !== canonicalDocument(asDoc(row.expected))) {
      stale.push(`${row.name}: expected document no longer matches the TS oracle`);
    }
  }
  return stale;
}

function compareStringMaps(
  label: string,
  field: string,
  got: ConfigLayersStringMap,
  want: ConfigLayersStringMap,
  diffs: Diff[],
): void {
  const keys = new Set([...Object.keys(got), ...Object.keys(want)]);
  for (const key of [...keys].sort()) {
    const g = JSON.stringify(got[key]);
    const w = JSON.stringify(want[key]);
    if (g !== w) diffs.push(`${label}.${field}.${key}: blood ${g} ts ${w}`);
  }
}

function compareShadowedMaps(
  label: string,
  got: ConfigLayersShadowedMap,
  want: ConfigLayersShadowedMap,
  diffs: Diff[],
): void {
  const keys = new Set([...Object.keys(got), ...Object.keys(want)]);
  for (const key of [...keys].sort()) {
    const g = JSON.stringify(got[key]);
    const w = JSON.stringify(want[key]);
    if (g !== w) diffs.push(`${label}.shadowed.${key}: blood ${g} ts ${w}`);
  }
}

function compareDoc(
  label: string,
  got: ConfigLayersDoc,
  want: ConfigLayersDoc,
  diffs: Diff[],
): void {
  compareStringMaps(label, "toml", got.toml, want.toml, diffs);
  compareStringMaps(label, "admitted", got.admitted, want.admitted, diffs);
  compareStringMaps(label, "dotenv", got.dotenv, want.dotenv, diffs);
  compareStringMaps(label, "effective", got.effective, want.effective, diffs);
  compareStringMaps(label, "sources", got.sources, want.sources, diffs);
  compareShadowedMaps(label, got.shadowed, want.shadowed, diffs);
  if (JSON.stringify(got.warnings) !== JSON.stringify(want.warnings)) {
    diffs.push(
      `${label}.warnings: blood ${JSON.stringify(got.warnings)} ts ${JSON.stringify(want.warnings)}`,
    );
  }
  if (got.toml_parse_error !== want.toml_parse_error) {
    diffs.push(
      `${label}.toml_parse_error: blood ${got.toml_parse_error} ts ${want.toml_parse_error}`,
    );
  }
}

function compareFixtureText(rows: ReadonlyArray<FixtureRow>, output: ReadonlyArray<Doc>): Diff[] {
  if (output.length !== rows.length) {
    return [`case count blood=${output.length} fixture=${rows.length}`];
  }
  const diffs: Diff[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const got = output[index];
    if (row === undefined || got === undefined) continue;
    if (got.name !== row.name) {
      diffs.push(`${row.name}: blood case name is ${got.name}`);
      continue;
    }
    compareDoc(row.name, asDoc(got), normalizeConfigLayers(toCase(row)), diffs);
  }
  return diffs;
}

const configLayers = {
  id: "config-layers",
  fixture: "fixtures/config-layers-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = fixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`config-layers fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data.cases);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = fixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`config-layers fixture malformed: ${parsed.error.message}`];
    const rowsParsed = outputSchema.safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`config-layers blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data.cases, rowsParsed.data.cases);
  },
};

export { configLayers };
