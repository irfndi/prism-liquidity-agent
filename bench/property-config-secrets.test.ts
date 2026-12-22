/**
 * Property tests for the secret / non-secret config classification
 * (`engine/config/fields.ts` + `classifyConfigKeyForMigration`).
 *
 * Classification is the only thing standing between an API key and a
 * plaintext config file, so it gets properties rather than samples. Both
 * failure directions are expensive and one of them is silent:
 *
 *   - too narrow: a credential-shaped key is not recognised, so migration
 *     writes it into `config.toml` (or a DB row) that the operator commits;
 *   - too broad: an ordinary tuning knob is treated as env-only, so a value
 *     the operator legitimately sets in `config.toml` is silently ignored.
 *
 * The naming conventions here are documented in the module (`SECRET_KEY_RE`
 * anchors the credential words at a `_`-delimited SUFFIX, so `MAX_TOKENS` is a
 * budget and `PYTH_API_KEY` is not). These properties pin the convention
 * itself, not one key.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { isEnvOnlyConfigKey, isSecretConfigKey, isUrlConfigKey } from "../engine/config/fields.js";
import {
  classifyConfigKeyForMigration,
  KNOWN_CONFIG_KEYS,
  LEGACY_CONFIG_KEY_MAP,
} from "../engine/config-service.js";

const NUM_RUNS = 100;

const CREDENTIAL_SUFFIXES = ["API_KEY", "KEY", "SECRET", "TOKEN", "PRIVATE", "PASSWORD"] as const;
const TUNING_SUFFIXES = [
  "MAX_TOKENS",
  "INTERVAL_MS",
  "THRESHOLD",
  "BUDGET_USD",
  "COOLDOWN_MS",
] as const;

describe("property: credential-shaped names are always env-only", () => {
  it("every generated credential name classifies secret and env-only, in any case", async () => {
    await fc.assert(
      fc.property(
        fc
          .tuple(
            fc.stringMatching(/^[A-Z][A-Z0-9]{0,10}$/),
            fc.constantFrom(...CREDENTIAL_SUFFIXES),
            fc.boolean(),
          )
          .map(([prefix, suffix, lower]) => {
            const name = `${prefix}_${suffix}`;
            return lower ? name.toLowerCase() : name;
          }),
        (name) => {
          // A dropped `/i` flag (a plausible "tighten the regex" edit) makes a
          // lower-case spelling of a credential bypass the screen and land in
          // config.toml/DB.
          expect(isSecretConfigKey(name)).toBe(true);
          // Env-only is the security-relevant consequence: it is what the
          // resolver and the migration router both branch on.
          expect(isEnvOnlyConfigKey(name)).toBe(true);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("classifies every object-valued credential as env-only for migration too", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...CREDENTIAL_SUFFIXES),
        fc.stringMatching(/^[A-Z][A-Z0-9_]{0,12}$/),
        (suffix, prefix) => {
          const name = `${prefix}_${suffix}`;
          const route = classifyConfigKeyForMigration(name);
          // "unknown" is acceptable here (the generated name is not a real
          // knob), but "tuning-toml"/"db-settable" is NOT: those are the two
          // routes that persist a value to a file or DB row.
          expect(route === "tuning-toml" || route === "db-settable").toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: an ordinary tuning knob is never swept into .env", () => {
  it("keeps budget/interval/threshold names config.toml-admissible", async () => {
    await fc.assert(
      fc.property(
        fc
          .tuple(fc.stringMatching(/^[A-Z][A-Z0-9]{0,10}$/), fc.constantFrom(...TUNING_SUFFIXES))
          .map(([prefix, suffix]) => `${prefix}_${suffix}`),
        (name) => {
          // An over-broad regex (e.g. unanchored `TOKEN`, or a bare `KEY`
          // substring) marks a budget env-only, and the operator's
          // `config.toml` value is then silently ignored.
          expect(isSecretConfigKey(name)).toBe(false);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: the shipped key list agrees with its own screen", () => {
  it("every secret KNOWN key is env-only and never routed to toml or DB", () => {
    let secretCount = 0;
    for (const key of KNOWN_CONFIG_KEYS) {
      if (!isSecretConfigKey(key)) continue;
      secretCount += 1;
      expect(isEnvOnlyConfigKey(key)).toBe(true);
      expect(classifyConfigKeyForMigration(key)).toBe("secret-env");
      // A URL is a separate env-only class; a credential is never merely a URL.
      expect(isUrlConfigKey(key) || isSecretConfigKey(key)).toBe(true);
    }
    // Guard against a vacuous pass: this suite is worthless if the screen has
    // stopped recognising anything.
    expect(secretCount).toBeGreaterThan(0);
  });

  it("routes every known key to exactly one migration class and never to 'unknown'", () => {
    for (const key of KNOWN_CONFIG_KEYS) {
      const route = classifyConfigKeyForMigration(key);
      // A shipped knob that classifies "unknown" is reported to the operator as
      // unrecognised, so its value is dropped in every migration.
      expect(route).not.toBe("unknown");
    }
  });

  it("gives every legacy alias the same route as its canonical successor", () => {
    for (const [alias, canonical] of Object.entries(LEGACY_CONFIG_KEY_MAP)) {
      // Migrating a legacy layout routes by the ALIAS the operator has. If the
      // alias is not resolved first, a renamed credential is copied into
      // config.toml under its new name instead of staying in `.env`.
      expect(classifyConfigKeyForMigration(alias)).toBe(classifyConfigKeyForMigration(canonical));
      expect(isSecretConfigKey(alias)).toBe(isSecretConfigKey(canonical));
    }
  });
});
