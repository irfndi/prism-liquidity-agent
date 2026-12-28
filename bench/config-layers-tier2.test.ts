/**
 * Config layers PR 5: Tier 2 research/experimental registry
 * (`docs/config-layers.md` §4, §11). The registry is data-only: no loader or
 * AppConfig behaviour changes, and every Tier 2 key carries owner/expiry/
 * paper-only metadata mirrored in the separate research doc.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { expandTier0Preset, TIER0_ENV_KEYS } from "../engine/config/tier0.js";
import { TIER0_PRESET_NAMES } from "../engine/config/presets.js";
import { TIER1_ENV_KEYS, TIER2_RESEARCH_ENV_KEYS } from "../engine/config/tiers.js";
import {
  RESEARCH_DOC_PATH,
  RESEARCH_FLAG_REGISTRY,
  RESEARCH_REGISTRY_LANDING_DATE,
  RESEARCH_REGISTRY_MAX_HORIZON_DAYS,
  researchRegistryEntry,
} from "../engine/config/research-registry.js";

const root = join(import.meta.dirname, "..");

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

describe("Tier 2 research registry", () => {
  it("classifies every known config key into exactly one tier", () => {
    const tiers = [...TIER0_ENV_KEYS, ...TIER1_ENV_KEYS, ...TIER2_RESEARCH_ENV_KEYS];
    expect(new Set(tiers).size).toBe(tiers.length);
    expect([...tiers].sort()).toEqual([...KNOWN_CONFIG_KEYS].sort());
    expect(TIER2_RESEARCH_ENV_KEYS.length).toBeGreaterThan(0);
  });

  it("keeps Tier 2 keys out of the Tier 0 launch surface", () => {
    const tier2 = new Set(TIER2_RESEARCH_ENV_KEYS);
    expect(TIER0_ENV_KEYS.filter((key) => tier2.has(key))).toEqual([]);
    for (const preset of TIER0_PRESET_NAMES) {
      const leaked = [...expandTier0Preset(preset).keys()].filter((key) => tier2.has(key));
      expect(leaked, `preset ${preset}`).toEqual([]);
    }
  });

  it("registers every Tier 2 key with complete metadata", () => {
    expect(RESEARCH_FLAG_REGISTRY.length).toBe(TIER2_RESEARCH_ENV_KEYS.length);
    expect(new Set(RESEARCH_FLAG_REGISTRY.map((entry) => entry.key))).toEqual(
      new Set(TIER2_RESEARCH_ENV_KEYS),
    );
    const maxExpiry = (() => {
      const date = new Date(`${RESEARCH_REGISTRY_LANDING_DATE}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + RESEARCH_REGISTRY_MAX_HORIZON_DAYS);
      return date.toISOString().slice(0, 10);
    })();
    for (const entry of RESEARCH_FLAG_REGISTRY) {
      expect(entry.owner, entry.key).toMatch(/^@[A-Za-z0-9-]+$|^[A-Z][A-Z0-9]+-\d+$/);
      expect([true, false], entry.key).toContain(entry.paperOnly);
      expect(["monthly", "quarterly", "annual"], entry.key).toContain(entry.reviewCadence);
      expect(entry.expiresOn, entry.key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.expiresOn >= RESEARCH_REGISTRY_LANDING_DATE, entry.key).toBe(true);
      expect(
        daysBetween(RESEARCH_REGISTRY_LANDING_DATE, entry.expiresOn),
        entry.key,
      ).toBeLessThanOrEqual(RESEARCH_REGISTRY_MAX_HORIZON_DAYS);
      expect(entry.expiresOn <= maxExpiry, entry.key).toBe(true);
      expect(entry.doc.startsWith(`${RESEARCH_DOC_PATH}#`), entry.key).toBe(true);
      expect(researchRegistryEntry(entry.key)).toBe(entry);
    }
    expect(researchRegistryEntry("NOT_A_KEY")).toBeUndefined();
  });

  it("mirrors every registry key in the separate research doc", () => {
    const researchDoc = readFileSync(join(root, RESEARCH_DOC_PATH), "utf8");
    for (const entry of RESEARCH_FLAG_REGISTRY) {
      const row = new RegExp(`^\\| \`${entry.key}\` \\|`, "m");
      expect(row.test(researchDoc), entry.key).toBe(true);
      const anchor = entry.doc.slice(entry.doc.indexOf("#") + 1);
      const heading = researchDoc
        .split("\n")
        .filter((line) => line.startsWith("## "))
        .some(
          (line) =>
            line
              .slice(3)
              .toLowerCase()
              .replace(/[^a-z0-9\s-]/g, "")
              .trim()
              .replace(/\s+/g, "-") === anchor,
        );
      expect(heading, `${entry.key} anchor ${anchor}`).toBe(true);
    }
  });

  it("keeps Tier 2 keys out of docs/environment.md reference rows and points to the research doc", () => {
    const envDoc = readFileSync(join(root, "docs/environment.md"), "utf8");
    const tier2 = new Set(TIER2_RESEARCH_ENV_KEYS);
    const leaked = envDoc
      .split("\n")
      .map((line) => /^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|/.exec(line)?.[1])
      .filter((key): key is string => key !== undefined && tier2.has(key));
    expect(leaked).toEqual([]);
    expect(envDoc).toContain(RESEARCH_DOC_PATH);
  });
});
