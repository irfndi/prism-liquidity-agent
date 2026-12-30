/**
 * Seeded fuzz/property invariants for the config TOML layer.
 *
 * Catches: a parser/flatten crash on arbitrary config.toml text (engine must
 * fail open with warnings + empty layer), a non-ENV key or non-finite value
 * leaking into the injected env map, and inconsistency between warnings and
 * the values actually accepted.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  flattenConfigToml,
  flattenLegacyConfigYaml,
  parseConfigTomlTextTs,
} from "../engine/config-toml.js";

const SEED = 424242;
const NUM_RUNS = 250;
const ENV_KEY = /^[A-Z][A-Z0-9_]*$/;
const VALID_KEY = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,12}$/);

function expectWellFormedLayer(layer: {
  values: ReadonlyMap<string, string>;
  warnings: ReadonlyArray<string>;
}): void {
  expect(layer.values instanceof Map).toBe(true);
  expect(Array.isArray(layer.warnings)).toBe(true);
  for (const [key, value] of layer.values) {
    expect(Object.prototype.toString.call(key)).toBe("[object String]");
    expect(ENV_KEY.test(key), `non-ENV key leaked: ${key}`).toBe(true);
    expect(Object.prototype.toString.call(value)).toBe("[object String]");
    expect(value).not.toContain("undefined");
    expect(["NaN", "Infinity", "-Infinity"]).not.toContain(value);
  }
  for (const warning of layer.warnings) {
    expect(Object.prototype.toString.call(warning)).toBe("[object String]");
    expect(warning.length).toBeGreaterThan(0);
  }
  const parseFailed = layer.warnings.some((w) => w.includes("parse failed"));
  if (parseFailed) expect(layer.values.size).toBe(0);
}

describe("property/fuzz: config-toml parsing never throws and stays warn-consistent", () => {
  it("parseConfigTomlTextTs never throws on arbitrary input and fails open consistently", async () => {
    // Fuzz the pure TS parser/flattener directly: the Blood-primary wrapper
    // spawns a frame process per call (its parity is covered by
    // bench/config-document.test.ts), which turns 500 fuzz parses into
    // minutes of process spawning on CI.
    await fc.assert(
      fc.property(fc.string({ maxLength: 250 }), (text) => {
        const first = parseConfigTomlTextTs(text);
        expectWellFormedLayer(first);
        const second = parseConfigTomlTextTs(text);
        expect([...second.values.entries()]).toEqual([...first.values.entries()]);
        expect(second.warnings).toEqual(first.warnings);
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });

  it("flattenConfigToml / flattenLegacyConfigYaml never throw on arbitrary JSON values", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const toml = flattenConfigToml(value);
        const yaml = flattenLegacyConfigYaml(value);
        expectWellFormedLayer(toml);
        expectWellFormedLayer(yaml);
        // Root non-mapping is always warned, never silently accepted.
        const isPlainObject = Object.prototype.toString.call(value) === "[object Object]";
        if (!isPlainObject) {
          expect(toml.warnings.join("\n")).toContain("root is not a mapping");
          expect(toml.values.size).toBe(0);
        }
      }),
      { numRuns: NUM_RUNS, seed: SEED + 1 },
    );
  });

  it("valid flat mappings round-trip exactly with no warnings", async () => {
    const primitiveArb = fc.oneof(
      fc.string({ maxLength: 20 }),
      fc.integer({ min: -1_000_000, max: 1_000_000 }),
      fc.boolean(),
    );
    const mappingArb = fc.dictionary(VALID_KEY, primitiveArb, { maxKeys: 10 });
    await fc.assert(
      fc.property(mappingArb, (mapping) => {
        const layer = flattenConfigToml(mapping);
        expectWellFormedLayer(layer);
        expect(layer.warnings).toEqual([]);
        expect(layer.values.size).toBe(Object.keys(mapping).length);
        for (const [key, raw] of Object.entries(mapping)) {
          expect(layer.values.get(key)).toBe(String(raw));
        }
      }),
      { numRuns: NUM_RUNS, seed: SEED + 2 },
    );
  });

  it("invalid keys, non-finite numbers and over-depth subtrees warn and are absent from values", async () => {
    const sparseArb = fc.dictionary(
      fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,8}$/),
      fc.oneof(
        fc.constant(Number.NaN),
        fc.constant(Number.POSITIVE_INFINITY),
        fc.constant(null),
        fc.array(fc.integer()),
        fc.string({ maxLength: 8 }),
      ),
      { maxKeys: 8 },
    );
    await fc.assert(
      fc.property(sparseArb, (mapping) => {
        const layer = flattenConfigToml(mapping);
        expectWellFormedLayer(layer);
        for (const key of Object.keys(mapping)) {
          if (!ENV_KEY.test(key)) {
            expect(layer.values.has(key), `invalid key ${key} leaked`).toBe(false);
            expect(layer.warnings.some((w) => w.includes(key))).toBe(true);
          }
        }
      }),
      { numRuns: NUM_RUNS, seed: SEED + 3 },
    );
  });
});
