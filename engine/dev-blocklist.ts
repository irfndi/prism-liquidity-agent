/**
 * Auto-learning dev-blocklist (Wave B, opt-in default OFF).
 *
 * A CONFIRMED rug — the same catastrophic-loss predicate that arms
 * `token_rug_block` for the drained token (`RUG_EXIT_LOSS_PCT`) — also
 * quarantines the rugged token's on-chain mint authority, the documented
 * deployer fallback the deployer blacklist already uses. A later pool from the
 * same deployer is refused at ENTER admission. The quarantine lives in the
 * existing `metadata` table (`dev_blocklist:deployer:<address>` = expiry epoch
 * ms), so there is no schema migration and no operator-maintained file write.
 *
 * This is an ENTER-admission control only. EXIT, settlement, claims, reconcile
 * and `prism close` never consult it: capital protection stays sovereign.
 *
 * Three implementations must agree on the integer eligibility kernel:
 *   - TS projection in `engine/dev-blocklist-kernel.ts`
 *   - Lean twin `dev_blocklist_quarantine` + `dev_blocklist_new_expiry` in
 *     `native/lean/PrismFormal/Kernels.lean` (laws in `Laws.lean`)
 *   - Blood `native/blood/dev_blocklist_kernels.blood` (parity fixture
 *     `native/blood/fixtures/dev-blocklist-cases.json`)
 *
 * Fail-open read policy: a metadata read error never blocks an ENTER (a broken
 * DB must not freeze admission) and never overwrites an existing row during a
 * learning write (that could shorten a longer quarantine). A SET quarantine
 * fails closed. Manual override (`DEV_BLOCKLIST_ALLOWLIST`) is checked before
 * every block and wins over every auto-learned row.
 */
import * as Effect from "effect/Effect";
import {
  devBlocklistMetadataKey,
  evaluateDevBlocklistQuarantine,
  isDevBlocklistActive,
  isDevBlocklistMajorOrSystem,
  parseDevBlocklistExpiry,
} from "./dev-blocklist-kernel.js";
import { createLogger } from "./logger.js";

const log = createLogger("dev-blocklist");

export const DEV_BLOCKLIST_DEFAULT_TTL_MS = 604_800_000;

/** The narrow metadata surface the dev blocklist needs (no migration). */
export interface DevBlocklistStore {
  readonly getMetadata: (key: string) => Effect.Effect<string | null, Error>;
  readonly getMetadataMany?:
    | ((keys: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, string>, Error>)
    | undefined;
  readonly setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
}

export interface DevBlocklistPolicy {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly allowlist: ReadonlySet<string>;
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
}

type DevBlocklistLearnOutcome =
  | { readonly status: "quarantined"; readonly deployer: string; readonly expiresAtMs: number }
  | { readonly status: "skipped"; readonly reason: string };

/**
 * Learn a quarantine from one confirmed-rug observation. Idempotent: a second
 * learn for the same deployer keeps the longer expiry. A read failure skips the
 * write (fail-open; a transient DB error must not shorten an existing row).
 */
function learnDevBlocklistQuarantine(
  store: DevBlocklistStore,
  policy: DevBlocklistPolicy,
  input: {
    readonly deployer: string | null;
    readonly confirmedRug: boolean;
    readonly nowMs?: number | undefined;
  },
): Effect.Effect<DevBlocklistLearnOutcome, never> {
  const deployer = input.deployer;
  if (!policy.enabled) return Effect.succeed({ status: "skipped", reason: "disabled" });
  if (!input.confirmedRug) {
    return Effect.succeed({ status: "skipped", reason: "not-a-confirmed-rug" });
  }
  if (deployer === null || deployer === "") {
    return Effect.succeed({ status: "skipped", reason: "deployer-unknown" });
  }
  const manuallyAllowlisted = policy.allowlist.has(deployer);
  if (manuallyAllowlisted) {
    return Effect.succeed({ status: "skipped", reason: "manually-allowlisted" });
  }
  if (isDevBlocklistMajorOrSystem(deployer, policy.stablecoinMints)) {
    return Effect.succeed({ status: "skipped", reason: "major-or-system" });
  }
  const nowMs = input.nowMs ?? Date.now();
  const key = devBlocklistMetadataKey(deployer);
  return Effect.gen(function* () {
    const raw = yield* store.getMetadata(key).pipe(
      Effect.catch((err) => {
        log.warn("Dev-blocklist existing expiry read failed — skipping learn write", {
          deployer,
          err: String(err),
        });
        return Effect.succeed(null);
      }),
    );
    const existing = parseDevBlocklistExpiry(raw);
    const verdict = evaluateDevBlocklistQuarantine({
      enabled: true,
      confirmedRug: true,
      deployerKnown: true,
      manuallyAllowlisted: false,
      isMajorOrSystem: false,
      nowMs,
      ttlMs: policy.ttlMs,
      existingExpiresAtMs: existing,
    });
    if (!verdict.quarantine) {
      return { status: "skipped", reason: "kernel-rejected" } as const;
    }
    if (verdict.newExpiresAtMs <= existing) {
      return { status: "quarantined", deployer, expiresAtMs: existing } as const;
    }
    let written = false;
    yield* store.setMetadata(key, String(verdict.newExpiresAtMs)).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          written = true;
        }),
      ),
      Effect.catch((err) => {
        log.warn("Dev-blocklist quarantine write failed — continuing fail-open", {
          deployer,
          err: String(err),
        });
        return Effect.void;
      }),
    );
    if (!written) return { status: "skipped", reason: "write-failed" } as const;
    return {
      status: "quarantined",
      deployer,
      expiresAtMs: verdict.newExpiresAtMs,
    } as const;
  });
}

export interface DevBlocklistActiveQuarantine {
  readonly deployer: string;
  readonly expiresAtMs: number;
}

/**
 * ENTER-admission read: the first non-allowlisted, non-major deployer with an
 * active (unexpired) quarantine. Metadata failures fail open (admission is
 * never frozen by a broken read). Disabled policy performs no read at all.
 */
export function findDevBlocklistedDeployer(
  store: DevBlocklistStore,
  policy: DevBlocklistPolicy,
  input: {
    readonly deployers: ReadonlyArray<string | null>;
    readonly nowMs?: number | undefined;
  },
): Effect.Effect<DevBlocklistActiveQuarantine | null, never> {
  if (!policy.enabled) return Effect.succeed(null);
  const nowMs = input.nowMs ?? Date.now();
  const candidates = input.deployers.filter(
    (deployer): deployer is string =>
      deployer !== null &&
      deployer !== "" &&
      !policy.allowlist.has(deployer) &&
      !isDevBlocklistMajorOrSystem(deployer, policy.stablecoinMints),
  );
  if (candidates.length === 0) return Effect.succeed(null);
  const keys = candidates.map(devBlocklistMetadataKey);
  const readAll: Effect.Effect<ReadonlyMap<string, string>, Error> = store.getMetadataMany !==
  undefined
    ? store.getMetadataMany(keys)
    : Effect.forEach(candidates, (deployer) =>
        store
          .getMetadata(devBlocklistMetadataKey(deployer))
          .pipe(Effect.map((raw) => [devBlocklistMetadataKey(deployer), raw ?? ""] as const)),
      ).pipe(Effect.map((entries) => new Map(entries)));
  return readAll.pipe(
    Effect.catch((err) => {
      log.warn("Dev-blocklist quarantine read failed — continuing fail-open", { err: String(err) });
      return Effect.succeed(new Map<string, string>());
    }),
    Effect.map((rows) => {
      for (const deployer of candidates) {
        const expiresAtMs = parseDevBlocklistExpiry(rows.get(devBlocklistMetadataKey(deployer)));
        if (isDevBlocklistActive(expiresAtMs, nowMs)) return { deployer, expiresAtMs };
      }
      return null;
    }),
  );
}

/** Mint-authority reader the adapter already exposes; narrow so tests can stub. */
export interface DevBlocklistAuthorityReader {
  readonly getMintAuthorities: (
    mint: string,
  ) => Effect.Effect<{ readonly mintAuthority: string | null }, Error>;
}

/**
 * Resolve the deployer (mint authority) for each confirmed-rugged mint and
 * learn a quarantine. RPC failures are per-mint fail-open: an unknown deployer
 * is never a fabricated address. Returns the learned deployers.
 */
export function learnDevBlocklistDeployersForMints(
  authorityReader: DevBlocklistAuthorityReader,
  store: DevBlocklistStore,
  policy: DevBlocklistPolicy,
  input: {
    readonly mints: ReadonlyArray<string>;
    readonly nowMs?: number | undefined;
  },
): Effect.Effect<ReadonlyArray<string>, never> {
  if (!policy.enabled || input.mints.length === 0) return Effect.succeed([]);
  return Effect.gen(function* () {
    const learned: string[] = [];
    for (const mint of input.mints) {
      const authority = yield* authorityReader.getMintAuthorities(mint).pipe(
        Effect.map((result) => result.mintAuthority),
        Effect.catch((err) => {
          log.warn("Confirmed rug deployer read failed — skipping learn for this mint", {
            mint,
            err: String(err),
          });
          return Effect.succeed(null);
        }),
      );
      const outcome = yield* learnDevBlocklistQuarantine(store, policy, {
        deployer: authority,
        confirmedRug: true,
        nowMs: input.nowMs,
      });
      if (outcome.status === "quarantined") {
        learned.push(outcome.deployer);
        log.info("Dev-blocklist quarantine learned from confirmed rug", {
          deployer: outcome.deployer,
          mint,
          expiresAtMs: outcome.expiresAtMs,
        });
      }
    }
    return learned;
  });
}

/** Convenience: policy from the validated config (single read site). */
export function devBlocklistPolicyFromConfig(config: {
  readonly devBlocklistAutoLearnEnabled?: boolean | undefined;
  readonly devBlocklistTtlMs?: number | undefined;
  readonly devBlocklistAllowlist?: ReadonlySet<string> | undefined;
  readonly stablecoinMints: ReadonlySet<string>;
}): DevBlocklistPolicy {
  const ttl = config.devBlocklistTtlMs;
  const ttlMs =
    ttl !== undefined && Number.isFinite(ttl) && ttl > 0 ? ttl : DEV_BLOCKLIST_DEFAULT_TTL_MS;
  return {
    enabled: config.devBlocklistAutoLearnEnabled === true,
    ttlMs,
    allowlist: config.devBlocklistAllowlist ?? new Set<string>(),
    stablecoinMints: config.stablecoinMints,
  };
}
