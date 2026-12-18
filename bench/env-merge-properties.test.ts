/**
 * Property tests for the merge-preserving `.env` writer (`prism setup`).
 *
 * Catches the field-critical failure modes that hand-written cases miss:
 * re-running setup corrupting its own output on a second run (non-idempotent
 * merge), silently dropping a user's custom key/comment or non-empty value
 * behind an empty wizard default, or duplicating a managed key.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { envValues, mergeEnvContent, parseEnvLines } from "../cli/env-merge.js";

const SEED = 20261214;
const NUM_RUNS = 300;

const keyArb = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,12}$/);
const valueArb = fc.stringMatching(/^[A-Za-z0-9_.,:/-]{0,24}$/);
const commentArb = fc.stringMatching(/^[A-Za-z0-9 _.,:/-]{0,20}$/);

const entryArb = fc.record({ key: keyArb, value: valueArb });
const uniqueEntriesArb = fc.uniqueArray(entryArb, {
  selector: (entry) => entry.key,
  maxLength: 8,
});

function renderEntries(entries: ReadonlyArray<{ key: string; value: string }>): string {
  return entries.map((entry) => `${entry.key}=${entry.value}`).join("\n");
}

function buildExisting(
  entries: ReadonlyArray<{ key: string; value: string }>,
  header: string | null,
  footer: string | null,
): string {
  const lines: string[] = [];
  if (header !== null) lines.push(`# ${header}`);
  for (const entry of entries) lines.push(`${entry.key}=${entry.value}`);
  if (footer !== null) lines.push(`# ${footer}`);
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function countKeyLines(content: string, key: string): number {
  return parseEnvLines(content).filter((line) => line.key === key).length;
}

describe("property: env-merge preserves user config and is idempotent", () => {
  it("merging twice with the same managed template is idempotent", async () => {
    await fc.assert(
      fc.property(
        uniqueEntriesArb,
        uniqueEntriesArb,
        fc.option(commentArb, { nil: null }),
        fc.option(commentArb, { nil: null }),
        (existingEntries, managedEntries, header, footer) => {
          const existing = buildExisting(existingEntries, header, footer);
          const managed = renderEntries(managedEntries);
          const once = mergeEnvContent(existing, managed);
          const twice = mergeEnvContent(once, managed);
          expect(twice).toBe(once);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });

  it("keeps every existing non-managed key and every comment line", async () => {
    await fc.assert(
      fc.property(
        uniqueEntriesArb,
        uniqueEntriesArb,
        fc.option(commentArb, { nil: null }),
        fc.option(commentArb, { nil: null }),
        (existingEntries, managedEntries, header, footer) => {
          const existing = buildExisting(existingEntries, header, footer);
          const managed = renderEntries(managedEntries);
          const merged = mergeEnvContent(existing, managed);
          const managedKeys = new Set(managedEntries.map((entry) => entry.key));
          const mergedValues = envValues(merged);

          for (const entry of existingEntries) {
            if (managedKeys.has(entry.key)) continue;
            expect(mergedValues.get(entry.key), `${entry.key} must survive`).toBe(entry.value);
          }
          if (header !== null) expect(merged).toContain(`# ${header}`);
          if (footer !== null) expect(merged).toContain(`# ${footer}`);
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 1 },
    );
  });

  it("never wipes a non-empty user value with an empty managed default and never duplicates keys", async () => {
    await fc.assert(
      fc.property(
        uniqueEntriesArb,
        uniqueEntriesArb.map((entries) =>
          entries.map((entry, index) => (index === 0 ? { ...entry, value: "" } : entry)),
        ),
        (existingEntries, managedEntries) => {
          const existing = buildExisting(existingEntries, null, null);
          const managed = renderEntries(managedEntries);
          const merged = mergeEnvContent(existing, managed);
          const existingValues = envValues(existing);
          const managedValues = envValues(managed);
          const mergedValues = envValues(merged);
          const allKeys = new Set([
            ...existingEntries.map((e) => e.key),
            ...managedEntries.map((e) => e.key),
          ]);

          for (const key of allKeys) {
            expect(countKeyLines(merged, key), `duplicate key ${key}`).toBe(1);
          }
          for (const [key, managedValue] of managedValues) {
            const existingValue = existingValues.get(key);
            if (managedValue === "" && existingValue !== undefined && existingValue !== "") {
              expect(mergedValues.get(key), `${key} non-empty value must survive`).toBe(
                existingValue,
              );
            } else {
              expect(mergedValues.get(key), `${key} takes managed value`).toBe(managedValue);
            }
          }
        },
      ),
      { numRuns: NUM_RUNS, seed: SEED + 2 },
    );
  });
});
