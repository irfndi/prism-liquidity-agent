import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  assessBlizzWallets,
  type BlizzAssessSettings,
  type BlizzVerdictCode,
  type BlizzWalletAssessment,
} from "../engine/blizz-wallet-service.js";
import {
  blizzBoostIncludedOracle as blizzBoostIncluded,
  isBlizzDisqualifiedOracle as isBlizzDisqualified,
} from "../scripts/blood/oracle-copy-signal.js";
import { applyCopySignalBoost } from "../engine/copy-trading-signals.js";
import type { FetchLike } from "../engine/token-risk-service.js";
import type { AgentDecision } from "../engine/types.js";

/**
 * Deterministic simulation of the Blizz overlay's pure core: verdict and
 * transport failures flip, time advances past the 15-minute TTL / 60-second
 * failure backoff, and the allowlist toggles. The host cache mirrors the
 * production closure rules in `engine/copy-trading-signals.ts` (15min
 * positive TTL, 60s failure backoff, keyed by url|period|enabled|wallets);
 * the live-closure wiring itself is covered by
 * `bench/blizz-wallet-filter.test.ts`.
 *
 * Invariants: boosted wallets ⊆ allowlisted and never a known `do_not_copy`;
 * unknown/failed verdicts keep the legacy boost; a local EXIT decision is
 * untouched; fetches stay within one batch per TTL window.
 */

const BASE_NOW = 1_800_000_000_000;
const TTL_MS = 15 * 60_000;
const BACKOFF_MS = 60_000;
const WALLETS = ["W1", "W2"] as const;
type WalletId = (typeof WALLETS)[number];
const VERDICT_CYCLE: ReadonlyArray<string> = [
  "copy_small",
  "watch",
  "do_not_copy",
  "no_data",
  "brand_new_verdict",
];

const SETTINGS: BlizzAssessSettings = {
  blizzApiKey: "sk_tear",
  blizzApiUrl: "https://blizz.example.com/api/v1",
  blizzWalletAssessEnabled: true,
  blizzWalletAssessPeriodDays: 14,
};

type Act =
  | { op: "advance"; byMs: number }
  | { op: "flipVerdict"; wallet: WalletId }
  | { op: "toggleFetchFail" }
  | { op: "toggleAllowlist"; wallet: WalletId }
  | { op: "assess" };

interface CacheEntry {
  readonly key: string;
  readonly fetchedAt: number;
  readonly assessments: ReadonlyMap<string, BlizzWalletAssessment>;
  readonly failed: boolean;
}

interface LastAssess {
  readonly allowlisted: ReadonlyArray<string>;
  readonly codes: Readonly<Record<string, BlizzVerdictCode | null>>;
  readonly boostWallets: ReadonlyArray<string>;
  readonly disqualified: ReadonlyArray<string>;
  readonly exitUnchanged: boolean;
}

interface App {
  now: number;
  verdictIndex: Record<WalletId, number>;
  fetchFails: boolean;
  allowlisted: Set<string>;
  cache: CacheEntry | null;
  windowFetches: number;
  fetchCalls: number;
  lastAssess: LastAssess | null;
}

interface Snap {
  readonly lastAssess: LastAssess | null;
  readonly windowFetches: number;
  readonly fetchFails: boolean;
}

interface AssessRequestBody {
  readonly wallets: string[];
  readonly period: number;
}

/** Read the JSON body our own assess call sent (string body by construction). */
function readAssessBody<T>(init: T): AssessRequestBody | null {
  // SAFETY: the fetch-init boundary established by assessBlizzWallets carries a JSON string body.
  const body = (init as RequestInit | undefined)?.body;
  if (Object.prototype.toString.call(body) !== "[object String]") return null;
  try {
    // SAFETY: the preceding branch establishes the asserted string type before this operation.
    return JSON.parse(body as string) as AssessRequestBody;
  } catch {
    return null;
  }
}

function verdictCodeOf(
  assessments: ReadonlyMap<string, BlizzWalletAssessment>,
  wallet: string,
): BlizzVerdictCode | null {
  return assessments.get(wallet)?.verdictCode ?? null;
}

function serveCached(app: App, key: string): ReadonlyMap<string, BlizzWalletAssessment> | null {
  const cached = app.cache;
  if (cached === null || cached.key !== key || app.now < cached.fetchedAt) return null;
  const age = app.now - cached.fetchedAt;
  if (age >= (cached.failed ? BACKOFF_MS : TTL_MS)) return null;
  return cached.failed ? new Map() : cached.assessments;
}

async function runAssess(app: App): Promise<void> {
  const candidates = WALLETS.filter((w) => app.allowlisted.has(w));
  const key = [
    "https://blizz.example.com/api/v1",
    "14",
    "enabled",
    [...candidates].sort().join(","),
  ].join("\u0000");
  let assessments = serveCached(app, key);
  if (assessments === null) {
    const fakeFetch: FetchLike = async (_input, init) => {
      app.fetchCalls += 1;
      if (app.fetchFails) throw new Error("tear blizz outage");
      const body = readAssessBody(init) ?? { wallets: [], period: 14 };
      return new Response(
        JSON.stringify({
          period: body.period,
          cached: false,
          wallets: body.wallets.map((wallet) => ({
            wallet,
            period: body.period,
            verdict: {
              code: VERDICT_CYCLE[
                (wallet === "W1" ? app.verdictIndex.W1 : app.verdictIndex.W2) ?? 0
              ],
              headline: "tear",
            },
            tier: "tier2",
            gates: [],
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    let failed = false;
    const fetched = await assessBlizzWallets(candidates, SETTINGS, fakeFetch, {
      onBatchFailure: () => {
        failed = true;
      },
    });
    assessments = failed ? new Map() : fetched;
    app.cache = { key, fetchedAt: app.now, assessments, failed };
    app.windowFetches = candidates.length === 0 ? 0 : 1;
  }
  const codes: Record<string, BlizzVerdictCode | null> = {};
  for (const wallet of WALLETS) codes[wallet] = verdictCodeOf(assessments, wallet);
  const boostWallets = candidates.filter((wallet) =>
    blizzBoostIncluded(app.allowlisted.has(wallet), codes[wallet]),
  );
  const disqualified = candidates.filter((wallet) => isBlizzDisqualified(codes[wallet]));
  const exitDecision: AgentDecision = {
    action: "EXIT",
    poolAddress: "pool",
    confidence: 0.9,
    reasoning: "local exit",
  };
  const exitAfter = applyCopySignalBoost(exitDecision, {
    boost: boostWallets.length > 0 ? 0.05 : 0,
    wallets: boostWallets,
    ignored: 0,
  });
  app.lastAssess = {
    allowlisted: [...candidates],
    codes,
    boostWallets,
    disqualified,
    exitUnchanged: exitAfter === exitDecision,
  };
}

const blizzHost = host<App, Act, { op: Act["op"] }, Snap>({
  open: () => ({
    now: BASE_NOW,
    verdictIndex: { W1: 0, W2: 0 },
    fetchFails: false,
    allowlisted: new Set<string>(WALLETS),
    cache: null,
    windowFetches: 0,
    fetchCalls: 0,
    lastAssess: null,
  }),
  act: async (app, action) => {
    if (action.op === "advance") {
      app.now += action.byMs;
      return { op: "advance" };
    }
    if (action.op === "flipVerdict") {
      app.verdictIndex[action.wallet] =
        (app.verdictIndex[action.wallet]! + 1) % VERDICT_CYCLE.length;
      return { op: "flipVerdict" };
    }
    if (action.op === "toggleFetchFail") {
      app.fetchFails = !app.fetchFails;
      return { op: "toggleFetchFail" };
    }
    if (action.op === "toggleAllowlist") {
      if (app.allowlisted.has(action.wallet)) app.allowlisted.delete(action.wallet);
      else app.allowlisted.add(action.wallet);
      return { op: "toggleAllowlist" };
    }
    await runAssess(app);
    return { op: "assess" };
  },
  observe: (app) => ({
    lastAssess: app.lastAssess,
    windowFetches: app.windowFetches,
    fetchFails: app.fetchFails,
  }),
});

export default test<Act, undefined, { blizz: typeof blizzHost }>({
  id: "blizz-wallet-filter-overlay",
  description:
    "known do_not_copy verdicts leave the boost while unknown/failed verdicts keep it; EXIT untouched; fetches bounded per TTL window",
  maxSteps: 10,
  hosts: { blizz: blizzHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "assess" }, 4),
      choice<Act>({ op: "flipVerdict", wallet: "W1" }, 3),
      choice<Act>({ op: "flipVerdict", wallet: "W2" }, 2),
      choice<Act>({ op: "toggleFetchFail" }, 2),
      choice<Act>({ op: "toggleAllowlist", wallet: "W1" }, 1),
      choice<Act>({ op: "toggleAllowlist", wallet: "W2" }, 1),
      choice<Act>({ op: "advance", byMs: 30_000 }, 2),
      choice<Act>({ op: "advance", byMs: 61_000 }, 2),
      choice<Act>({ op: "advance", byMs: TTL_MS + 1_000 }, 2),
    ];
  },
  act(w, action) {
    w.hosts.blizz.send(action);
  },
  check(w) {
    const { lastAssess, windowFetches } = w.snapshots.blizz;
    assert(
      windowFetches <= 1,
      "blizz-fetches-within-one-batch-per-window",
      `fetches=${windowFetches}`,
    );
    if (lastAssess === null) return;
    assert(lastAssess.exitUnchanged, "blizz-exit-decision-untouched", "EXIT changed under overlay");
    for (const wallet of lastAssess.boostWallets) {
      assert(
        lastAssess.allowlisted.includes(wallet),
        "blizz-boost-wallets-allowlisted",
        `wallet=${wallet}`,
      );
      assert(
        !isBlizzDisqualified(lastAssess.codes[wallet] ?? null),
        "blizz-known-do-not-copy-never-boosted",
        `wallet=${wallet} code=${String(lastAssess.codes[wallet])}`,
      );
    }
    for (const wallet of lastAssess.allowlisted) {
      const code = lastAssess.codes[wallet] ?? null;
      if (!isBlizzDisqualified(code)) {
        assert(
          lastAssess.boostWallets.includes(wallet),
          "blizz-unknown-or-clean-verdict-keeps-legacy-boost",
          `wallet=${wallet} code=${String(code)}`,
        );
      } else {
        assert(
          lastAssess.disqualified.includes(wallet),
          "blizz-disqualified-listed",
          `wallet=${wallet}`,
        );
      }
    }
  },
});
