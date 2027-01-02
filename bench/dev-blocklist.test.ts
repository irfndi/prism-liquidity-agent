import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  DEV_BLOCKLIST_DEFAULT_TTL_MS,
  devBlocklistPolicyFromConfig,
  findDevBlocklistedDeployer,
  learnDevBlocklistDeployersForMints,
} from "../engine/dev-blocklist.js";
import {
  devBlocklistMetadataKey,
  evaluateDevBlocklistQuarantine,
  isDevBlocklistActive,
  isDevBlocklistMajorOrSystem,
  parseDevBlocklistExpiry,
} from "../engine/dev-blocklist-kernel.js";
import { SOL_MINT } from "../engine/constants.js";

const DEPLOYER = "RugDeployer111111111111111111111111111111";
const OTHER_DEPLOYER = "OtherDeployer11111111111111111111111111111";
const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

type Policy = Parameters<typeof findDevBlocklistedDeployer>[1];
type Store = Parameters<typeof findDevBlocklistedDeployer>[0];

function policy(overrides: Partial<Policy> = {}): Policy {
  return {
    enabled: true,
    ttlMs: 7 * DAY,
    allowlist: new Set<string>(),
    stablecoinMints: new Set<string>(),
    ...overrides,
  };
}

/** Drive the production learning path with a stub mint-authority reader. */
function learn(
  db: Store,
  p: Policy,
  deployer: string | null,
  nowMs = NOW,
): Effect.Effect<ReadonlyArray<string>, never> {
  return learnDevBlocklistDeployersForMints(
    {
      getMintAuthorities: () => Effect.succeed({ mintAuthority: deployer }),
    },
    db,
    p,
    { mints: ["StubMint1111111111111111111111111111111111"], nowMs },
  );
}

describe("dev-blocklist integer eligibility kernel", () => {
  const base = {
    enabled: true,
    confirmedRug: true,
    deployerKnown: true,
    manuallyAllowlisted: false,
    isMajorOrSystem: false,
    nowMs: NOW,
    ttlMs: 7 * DAY,
    existingExpiresAtMs: 0,
  };

  it("quarantines a confirmed rug with a known deployer and sets now + ttl", () => {
    const verdict = evaluateDevBlocklistQuarantine(base);
    expect(verdict.quarantine).toBe(true);
    expect(verdict.newExpiresAtMs).toBe(NOW + 7 * DAY);
  });

  it("is inert when the master switch is off", () => {
    const verdict = evaluateDevBlocklistQuarantine({ ...base, enabled: false });
    expect(verdict).toEqual({ quarantine: false, newExpiresAtMs: 0 });
  });

  it("never quarantines an unconfirmed rug or an unknown deployer", () => {
    expect(evaluateDevBlocklistQuarantine({ ...base, confirmedRug: false }).quarantine).toBe(false);
    expect(evaluateDevBlocklistQuarantine({ ...base, deployerKnown: false }).quarantine).toBe(
      false,
    );
  });

  it("never quarantines a manually allowlisted deployer or a major/system address", () => {
    expect(evaluateDevBlocklistQuarantine({ ...base, manuallyAllowlisted: true }).quarantine).toBe(
      false,
    );
    expect(evaluateDevBlocklistQuarantine({ ...base, isMajorOrSystem: true }).quarantine).toBe(
      false,
    );
  });

  it("never shortens an existing longer quarantine and preserves it on skip", () => {
    const existing = NOW + 30 * DAY;
    expect(
      evaluateDevBlocklistQuarantine({ ...base, existingExpiresAtMs: existing }).newExpiresAtMs,
    ).toBe(existing);
    expect(
      evaluateDevBlocklistQuarantine({
        ...base,
        confirmedRug: false,
        existingExpiresAtMs: existing,
      }),
    ).toEqual({ quarantine: false, newExpiresAtMs: existing });
  });

  it("keeps TTL monotonicity at a zero TTL", () => {
    const verdict = evaluateDevBlocklistQuarantine({ ...base, ttlMs: 0 });
    expect(verdict.quarantine).toBe(true);
    expect(verdict.newExpiresAtMs).toBeGreaterThanOrEqual(NOW);
  });

  it("parses stored expiries and major/system addresses defensively", () => {
    expect(parseDevBlocklistExpiry(null)).toBe(0);
    expect(parseDevBlocklistExpiry("not-a-number")).toBe(0);
    expect(parseDevBlocklistExpiry(String(NOW))).toBe(NOW);
    expect(isDevBlocklistActive(NOW + 1, NOW)).toBe(true);
    expect(isDevBlocklistActive(NOW, NOW)).toBe(false);
    expect(isDevBlocklistMajorOrSystem(SOL_MINT)).toBe(true);
    expect(isDevBlocklistMajorOrSystem(DEPLOYER)).toBe(false);
  });
});

async function withDb<R>(effect: Effect.Effect<R, Error, DbService>): Promise<R> {
  return Effect.runPromise(Effect.provide(effect, DbLive(":memory:")));
}

describe("dev-blocklist storage + learning over the metadata table", () => {
  it("learns a quarantine on a confirmed rug and blocks the deployer until TTL expiry", async () => {
    const result = await withDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const learned = yield* learn(db, policy(), DEPLOYER);
        const key = devBlocklistMetadataKey(DEPLOYER);
        const stored = yield* db.getMetadata(key);
        const activeNow = yield* findDevBlocklistedDeployer(db, policy(), {
          deployers: [DEPLOYER],
          nowMs: NOW + 1,
        });
        const expiredAfterTtl = yield* findDevBlocklistedDeployer(db, policy(), {
          deployers: [DEPLOYER],
          nowMs: NOW + 7 * DAY,
        });
        return { learned, stored, activeNow, expiredAfterTtl };
      }),
    );
    expect(result.learned).toEqual([DEPLOYER]);
    expect(result.stored).toBe(String(NOW + 7 * DAY));
    expect(result.activeNow?.deployer).toBe(DEPLOYER);
    expect(result.expiredAfterTtl).toBeNull();
  });

  it("is completely inert when auto-learn is off (no read, no write)", async () => {
    const result = await withDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const learned = yield* learn(db, policy({ enabled: false }), DEPLOYER);
        const stored = yield* db.getMetadata(devBlocklistMetadataKey(DEPLOYER));
        // A pre-existing row must not be read (or treated as active) while off.
        yield* db.setMetadata(devBlocklistMetadataKey(OTHER_DEPLOYER), String(NOW + DAY));
        const read = yield* findDevBlocklistedDeployer(db, policy({ enabled: false }), {
          deployers: [OTHER_DEPLOYER],
          nowMs: NOW,
        });
        return { learned, stored, read };
      }),
    );
    expect(result.learned).toEqual([]);
    expect(result.stored).toBeNull();
    expect(result.read).toBeNull();
  });

  it("skips unknown deployers without writing", async () => {
    const result = await withDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const learned = yield* learn(db, policy(), null);
        return {
          learned,
          stored: yield* db.getMetadata(devBlocklistMetadataKey(DEPLOYER)),
        };
      }),
    );
    expect(result.learned).toEqual([]);
    expect(result.stored).toBeNull();
  });

  it("manual allowlist wins over an existing quarantine row", async () => {
    const result = await withDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(devBlocklistMetadataKey(DEPLOYER), String(NOW + DAY));
        const learned = yield* learn(db, policy({ allowlist: new Set([DEPLOYER]) }), DEPLOYER);
        const read = yield* findDevBlocklistedDeployer(
          db,
          policy({ allowlist: new Set([DEPLOYER]) }),
          { deployers: [DEPLOYER], nowMs: NOW },
        );
        return { learned, read };
      }),
    );
    expect(result.learned).toEqual([]);
    expect(result.read).toBeNull();
  });

  it("re-learn preserves a longer existing quarantine", async () => {
    const result = await withDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const longer = NOW + 30 * DAY;
        yield* db.setMetadata(devBlocklistMetadataKey(DEPLOYER), String(longer));
        const learned = yield* learn(db, policy(), DEPLOYER);
        return {
          learned,
          stored: yield* db.getMetadata(devBlocklistMetadataKey(DEPLOYER)),
        };
      }),
    );
    expect(result.learned).toEqual([DEPLOYER]);
    expect(result.stored).toBe(String(NOW + 30 * DAY));
  });

  it("resolves per-mint authorities and learns the confirmed-rug deployer only", async () => {
    const result = await withDb(
      Effect.gen(function* () {
        const db = yield* DbService;
        const rugMint = "RugMint11111111111111111111111111111111111";
        const learned = yield* learnDevBlocklistDeployersForMints(
          {
            getMintAuthorities: (mint: string) =>
              Effect.succeed({
                mintAuthority: mint === rugMint ? DEPLOYER : null,
              }),
          },
          db,
          policy(),
          {
            mints: [rugMint, "RenouncedMint1111111111111111111111111111"],
            nowMs: NOW,
          },
        );
        return {
          learned,
          stored: yield* db.getMetadata(devBlocklistMetadataKey(DEPLOYER)),
        };
      }),
    );
    expect(result.learned).toEqual([DEPLOYER]);
    expect(result.stored).toBe(String(NOW + 7 * DAY));
  });

  it("derives the policy from validated config and defaults a bad TTL", () => {
    const fromConfig = devBlocklistPolicyFromConfig({
      devBlocklistAutoLearnEnabled: true,
      devBlocklistTtlMs: 0,
      devBlocklistAllowlist: new Set([DEPLOYER]),
      stablecoinMints: new Set(),
    });
    expect(fromConfig.enabled).toBe(true);
    expect(fromConfig.ttlMs).toBe(DEV_BLOCKLIST_DEFAULT_TTL_MS);
    expect(fromConfig.allowlist.has(DEPLOYER)).toBe(true);
  });
});
