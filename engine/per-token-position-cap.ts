/**
 * Opt-in per-token open-position cap (`MAX_POSITIONS_PER_TOKEN`).
 *
 * A pool's "base"/meme leg can back several different pools — the same token
 * quoted in SOL at two bin steps, or TOKEN/SOL plus TOKEN/USDC. The per-pool
 * cap (`MAX_POSITIONS_PER_POOL`) cannot see that correlation, so a book can
 * stack one token's failure mode across every slot. This helper counts open
 * positions by NON-MAJOR leg mint and refuses a further ENTER on a token that
 * has reached the configured cap.
 *
 * Majors are never capped: the native SOL mint and every configured
 * `STABLECOIN_MINTS` entry are exempt, both as candidate legs and as the
 * matching side of an open position. Legacy position rows without persisted
 * leg mints simply cannot match (unknown is not a block), and a cap of 0 (the
 * default) disables the gate entirely.
 *
 * ENTER-only by design: the caller must not route EXIT or REBALANCE here —
 * capital protection and position management are never capped.
 */

import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { SOL_MINT } from "./constants.js";
import { createLogger } from "./logger.js";

const logger = createLogger("small-predicates");

/** The leg-mint surface the cap reads from an open position. */
interface PerTokenCapPosition {
  readonly tokenXMint?: string | null | undefined;
  readonly tokenYMint?: string | null | undefined;
}

export interface PerTokenPositionCapInput {
  /** Candidate pool leg mints (`PoolState.tokenX` / `tokenY`). */
  readonly candidateTokenMints: ReadonlyArray<string | null | undefined>;
  /** Currently open positions, including ones opened earlier this cycle. */
  readonly openPositions: ReadonlyArray<PerTokenCapPosition>;
  /** `MAX_POSITIONS_PER_TOKEN`; a non-positive or non-finite value disables. */
  readonly maxPositionsPerToken: number;
  /** `STABLECOIN_MINTS` allowlist; allowlisted stables are majors here. */
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
}

export type PerTokenPositionCapVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      /** The non-major candidate mint whose count reached the cap. */
      readonly mint: string;
      readonly openCount: number;
      readonly maxPositionsPerToken: number;
      readonly reason: string;
    };

export interface PerTokenCapDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const FAMILY = "small-predicates";

const perTokenRowSchema = z
  .array(
    z.object({
      family: z.literal("per_token_cap"),
      name: z.string(),
      allowed: z.boolean(),
      blocked_id: z.number().int().nonnegative(),
      open_count: z.number().int().nonnegative(),
    }),
  )
  .length(1)
  .transform((rows) => ({
    allowed: rows[0]?.allowed ?? true,
    blockedId: rows[0]?.blocked_id ?? 0,
    openCount: rows[0]?.open_count ?? 0,
  }));

/** Candidate mints that can carry the cap: present, not SOL, not an
 *  allowlisted stablecoin (the host provenance filter; the kernel dedupes). */
function nonMajorTokenMints(
  candidateTokenMints: ReadonlyArray<string | null | undefined>,
  stablecoinMints: ReadonlySet<string> | undefined,
): string[] {
  const mints: string[] = [];
  for (const mint of candidateTokenMints) {
    if (mint === null || mint === undefined || mint.length === 0) continue;
    if (mint === SOL_MINT) continue;
    if (stablecoinMints?.has(mint) === true) continue;
    mints.push(mint);
  }
  return mints;
}

/**
 * Verdict for one candidate pool's ENTER, Blood primary (`small-predicates`
 * `per_token_cap`): the host maps mints to dense integer ids and the kernel
 * dedupes non-major candidates, counts open legs and picks the first blocked
 * mint in pool-leg order. Worker-unavailable failure policy: fail CLOSED
 * (refuse ENTER while the cap cannot be verified).
 */
export async function checkPerTokenPositionCap(
  input: PerTokenPositionCapInput,
  deps: PerTokenCapDeps = {},
): Promise<PerTokenPositionCapVerdict> {
  if (!Number.isFinite(input.maxPositionsPerToken) || input.maxPositionsPerToken <= 0) {
    return { allowed: true };
  }
  const configuredCap = input.maxPositionsPerToken;
  const cap = Math.ceil(configuredCap);
  if (!Number.isSafeInteger(cap) || cap <= 0) return { allowed: true };
  const candidateMints = nonMajorTokenMints(input.candidateTokenMints, input.stablecoinMints);
  if (candidateMints.length === 0) return { allowed: true };
  const ids = new Map<string, number>();
  const mints = new Map<number, string>();
  let nextId = 1;
  const idOf = (mint: string | null | undefined): number => {
    if (mint === null || mint === undefined || mint.length === 0) return 0;
    const existing = ids.get(mint);
    if (existing !== undefined) return existing;
    const id = nextId;
    nextId += 1;
    ids.set(mint, id);
    mints.set(id, mint);
    return id;
  };
  const candidateIds = candidateMints.map((mint) => idOf(mint));
  const openX = input.openPositions.map((position) => idOf(position.tokenXMint));
  const openY = input.openPositions.map((position) => idOf(position.tokenYMint));
  const outcome = await runBloodKernelPrimary<{
    readonly allowed: boolean;
    readonly blockedId: number;
    readonly openCount: number;
  }>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [
        {
          name: "per-token-cap",
          cap,
          candidate_ids: candidateIds,
          open_x: openX,
          open_y: openY,
          expected_allowed: false,
          expected_blocked_id: 0,
          expected_open_count: 0,
        },
      ],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: perTokenRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood per_token_cap unavailable (${outcome.code}: ${outcome.message}) — fail-closed: refusing ENTER`,
    );
    return {
      allowed: false,
      mint: "unknown",
      openCount: 0,
      maxPositionsPerToken: configuredCap,
      reason:
        "[token-position-cap] Blood per-token cap kernel unavailable — refusing ENTER while the cap cannot be verified",
    };
  }
  const verdict = outcome.value;
  if (verdict.allowed) return { allowed: true };
  const mint = mints.get(verdict.blockedId) ?? "unknown";
  return {
    allowed: false,
    mint,
    openCount: verdict.openCount,
    maxPositionsPerToken: configuredCap,
    reason:
      `[token-position-cap] Per-token position cap reached for mint ${mint} ` +
      `(${verdict.openCount}/${configuredCap} open) — refusing ENTER on ` +
      `another pool sharing this token`,
  };
}

/** Refusal reason for one ENTER, or null when allowed (worker-absent fails closed). */
export async function checkPerTokenCapRefusal(
  input: PerTokenPositionCapInput,
  deps: PerTokenCapDeps = {},
): Promise<string | null> {
  const verdict = await checkPerTokenPositionCap(input, deps);
  return verdict.allowed ? null : verdict.reason;
}
