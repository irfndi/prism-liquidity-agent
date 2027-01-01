import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findRetiredConfigTomlKeys,
  findUnknownConfigTomlKeys,
  parseConfigTomlText,
} from "../engine/config-toml.js";
import { isRetiredConfigKey, KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { LEGACY_CONFIG_KEY_MAP } from "../engine/config/parse.js";

const ROOT = process.cwd();
const PROFILE_DIR = join(ROOT, "profiles");

const RETIRED_PROBES = [
  "BIDASK_FLIP_ENABLED",
  "SUPPORT_RANGE_ENABLED",
  "IDLE_REDEPLOY_ENABLED",
  "PYTH_ENABLED",
];

describe("config surface diet compatibility contract", () => {
  it("keeps retired keys off the known surface", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    for (const key of RETIRED_PROBES) {
      expect(isRetiredConfigKey(key)).toBe(true);
      expect(known.has(key)).toBe(false);
    }
  });

  it("keeps every shipped profile loadable with only known keys", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    const profiles = readdirSync(PROFILE_DIR).filter((name) => name.endsWith(".toml"));
    expect(profiles.length).toBeGreaterThan(0);
    for (const name of profiles) {
      const layer = parseConfigTomlText(readFileSync(join(PROFILE_DIR, name), "utf8"));
      expect(layer.parseError).toBeNull();
      const unknown = findUnknownConfigTomlKeys(layer.values);
      expect(unknown, `${name} has unknown keys`).toEqual([]);
      const retired = findRetiredConfigTomlKeys(layer.values);
      expect(retired, `${name} carries retired keys`).toEqual([]);
      for (const key of layer.values.keys()) {
        expect(known.has(key), `${name}: ${key}`).toBe(true);
      }
    }
  });

  it("reports a retired key as retired, not unknown, and never as a typo", () => {
    const retiredKeys = new Map([...RETIRED_PROBES].map((key) => [key, "true"]));
    expect(findUnknownConfigTomlKeys(retiredKeys)).toEqual([]);
    expect(findRetiredConfigTomlKeys(retiredKeys)).toEqual([...RETIRED_PROBES].sort());
  });

  it("keeps every legacy migration alias pointing at a known key", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    for (const [alias, target] of Object.entries(LEGACY_CONFIG_KEY_MAP)) {
      expect(known.has(target), `${alias} -> ${target}`).toBe(true);
    }
  });
});
