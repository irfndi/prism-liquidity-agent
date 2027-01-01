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

const RETIRED_KEYS = [
  "BIDASK_FLIP_COOLDOWN_MS",
  "BIDASK_FLIP_ENABLED",
  "BIDASK_FLIP_GAP_BINS",
  "BIDASK_FLIP_HALF_WIDTH_BINS",
  "BIDASK_FLIP_MAX_DRAWDOWN_24H_PCT",
  "BIDASK_FLIP_MIN_FEE_DENSITY",
  "IDLE_REDEPLOY_ENABLED",
  "IDLE_REDEPLOY_MAX_SIZE_PCT",
  "IDLE_REDEPLOY_MAX_SIZE_USD",
  "IDLE_REDEPLOY_THRESHOLD_USD",
  "PYTH_API_KEY",
  "PYTH_BASE_URL",
  "PYTH_ENABLED",
  "PYTH_MAX_STALENESS_MS",
  "SUPPORT_RANGE_ATH_EXTREME_PROXIMITY",
  "SUPPORT_RANGE_DEFAULT_LOWER_PCT",
  "SUPPORT_RANGE_ENABLED",
  "SUPPORT_RANGE_EXTENDED_LOWER_PCT",
  "SUPPORT_RANGE_INVALIDATION_STOP_PCT",
  "SUPPORT_RANGE_MAX_HOLD_MS",
  "SUPPORT_RANGE_UPPER_PCT",
];

describe("config surface diet compatibility contract", () => {
  it("keeps every retired key off the known surface", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    for (const key of RETIRED_KEYS) {
      expect(isRetiredConfigKey(key), key).toBe(true);
      expect(known.has(key), key).toBe(false);
    }
  });

  it("keeps every shipped profile loadable with only known keys", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    const profiles = readdirSync(PROFILE_DIR).filter((name) => name.endsWith(".toml"));
    expect(profiles.length).toBeGreaterThan(0);
    for (const name of profiles) {
      const layer = parseConfigTomlText(readFileSync(join(PROFILE_DIR, name), "utf8"));
      expect(layer.parseError).toBeNull();
      expect(layer.warnings, `${name} parser warnings`).toEqual([]);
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
    const retiredKeys = new Map([...RETIRED_KEYS].map((key) => [key, "true"]));
    expect(findUnknownConfigTomlKeys(retiredKeys)).toEqual([]);
    expect(findRetiredConfigTomlKeys(retiredKeys)).toEqual([...RETIRED_KEYS].sort());
  });

  it("keeps every legacy migration alias pointing at a known key", () => {
    const known = new Set(KNOWN_CONFIG_KEYS);
    for (const [alias, target] of Object.entries(LEGACY_CONFIG_KEY_MAP)) {
      expect(known.has(target), `${alias} -> ${target}`).toBe(true);
    }
  });
});
