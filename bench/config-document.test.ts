/**
 * Config-layer document normalization: Blood `config-layers` kernel is the
 * primary path for the TOML + `.env` parse/normalization that runs before
 * TypeScript zod/AppConfig validation; the TS implementation is the fallback
 * on outage and the parity oracle.
 *
 * Every fixture case must emit a byte-identical document on both paths.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";
import {
  normalizeConfigLayersDocument,
  type ConfigLayersCaseInput,
  type ConfigLayersDocument,
} from "../engine/config-document.js";
import { runConfigLayersKernelCases } from "../engine/blood-config-layers-kernel.js";
import {
  parseConfigTomlText,
  parseConfigTomlTextTs,
  parseDotEnvText,
  parseDotEnvTextTs,
} from "../engine/config-toml.js";
import { canonicalDocument } from "../scripts/blood/oracle-config-layers.js";

interface FixtureRow extends ConfigLayersCaseInput {
  readonly expected: ConfigLayersDocument;
}

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE_PATH = join(ROOT, "native/blood/fixtures/config-layers-cases.json");
const MISSING_BINARY = "/nonexistent/prism-blood-kernels";

// SAFETY: the committed config-layers fixture is a JSON document whose case shape
// the parity gate validates; this test reads the same rows.
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as { cases: FixtureRow[] };
const cases: FixtureRow[] = fixture.cases;
const bloodBinary = bloodBinaryPath();
const hasBloodBinary = bloodBinary !== null;
const liveBinary = bloodBinary ?? "";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function inputOf(row: FixtureRow): ConfigLayersCaseInput {
  return {
    name: row.name,
    config_toml: row.config_toml,
    dotenv: row.dotenv,
    env: row.env,
  };
}

describe("config-layer document normalization (TS fallback)", () => {
  it("emits the expected document for every fixture when the Blood binary is unavailable", () => {
    for (const row of cases) {
      const document = normalizeConfigLayersDocument(inputOf(row), { binary: null });
      expect(canonicalDocument(document)).toBe(canonicalDocument(row.expected));
    }
  });

  it("falls back to TS when PRISM_BLOOD_BIN points at a missing binary", () => {
    vi.stubEnv("PRISM_BLOOD_BIN", MISSING_BINARY);
    for (const row of cases) {
      const document = normalizeConfigLayersDocument(inputOf(row));
      expect(canonicalDocument(document)).toBe(canonicalDocument(row.expected));
    }
  });

  it("parse primitives keep working through the TS fallback on outage", () => {
    vi.stubEnv("PRISM_BLOOD_BIN", MISSING_BINARY);
    for (const row of cases) {
      const dotenv = row.dotenv !== null ? parseDotEnvText(row.dotenv) : null;
      if (row.dotenv !== null) {
        expect(dotenv).toEqual(parseDotEnvTextTs(row.dotenv));
      }
      if (row.config_toml !== null) {
        expect(parseConfigTomlText(row.config_toml)).toEqual(
          parseConfigTomlTextTs(row.config_toml),
        );
      }
    }
  });
});

describe.skipIf(!hasBloodBinary)("config-layer document normalization (Blood primary)", () => {
  it("kernel output matches the expected document for every fixture", () => {
    const results = runConfigLayersKernelCases(
      cases.map((row) => ({
        name: row.name,
        configToml: row.config_toml,
        dotenv: row.dotenv,
        env: row.env,
      })),
      { env: { PRISM_BLOOD_BIN: liveBinary } },
    );
    expect(results).not.toBeNull();
    expect(results?.length).toBe(cases.length);
    for (let index = 0; index < cases.length; index += 1) {
      const row = cases[index];
      const result = results?.[index];
      if (row === undefined || result === undefined) continue;
      expect(canonicalDocument(result)).toBe(canonicalDocument(row.expected));
    }
  });

  it("emits the expected document byte-for-byte for every fixture", () => {
    for (const row of cases) {
      const document = normalizeConfigLayersDocument(inputOf(row));
      expect(canonicalDocument(document)).toBe(canonicalDocument(row.expected));
    }
  });

  it("matches the TS fallback document from the same input", () => {
    for (const row of cases) {
      const blood = normalizeConfigLayersDocument(inputOf(row), {
        env: { PRISM_BLOOD_BIN: liveBinary },
      });
      const ts = normalizeConfigLayersDocument(inputOf(row), { binary: null });
      expect(canonicalDocument(blood)).toBe(canonicalDocument(ts));
    }
  });

  it("parses TOML and dotenv identically through Blood and the TS fallback", () => {
    for (const row of cases) {
      if (row.dotenv !== null) {
        vi.stubEnv("PRISM_BLOOD_BIN", liveBinary);
        const blood = parseDotEnvText(row.dotenv);
        vi.stubEnv("PRISM_BLOOD_BIN", MISSING_BINARY);
        const ts = parseDotEnvText(row.dotenv);
        expect(Object.fromEntries(blood)).toEqual(Object.fromEntries(ts));
      }
      if (row.config_toml !== null) {
        vi.stubEnv("PRISM_BLOOD_BIN", liveBinary);
        const blood = parseConfigTomlText(row.config_toml);
        vi.stubEnv("PRISM_BLOOD_BIN", MISSING_BINARY);
        const ts = parseConfigTomlText(row.config_toml);
        if (!blood.parseError) {
          expect(Object.fromEntries(blood.values)).toEqual(Object.fromEntries(ts.values));
          expect([...blood.warnings].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(
            [...ts.warnings].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
          );
        }
      }
    }
  });
});
