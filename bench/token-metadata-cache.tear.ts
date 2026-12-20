import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  deserializeCache,
  isStale,
  shouldRefresh,
  TOKEN_META_HARD_TTL_MS,
  TOKEN_META_SOFT_REFRESH_MS,
  type CacheEntry,
} from "../engine/token-metadata-cache.js";

const BASE_NOW = 1_700_000_000_000;

type RawPreset =
  | "valid"
  | "infinityFetchedAt"
  | "futureFetchedAt"
  | "infinityDecimals"
  | "infinityPrice";

type Act =
  | { op: "load"; preset: RawPreset }
  | { op: "advance"; kind: "soft" | "hard" | "huge" }
  | { op: "checkStale" };

type Reply = { op: Act["op"] };

interface LastCheck {
  readonly preset: RawPreset | null;
  readonly fetchedAt: number | null;
  readonly stale: boolean | null;
  readonly refresh: boolean | null;
  readonly now: number;
}

interface App {
  now: number;
  loadedPreset: RawPreset | null;
  entries: Map<string, CacheEntry>;
  lastCheck: LastCheck | null;
}

interface Snap {
  readonly now: number;
  readonly loadedPreset: RawPreset | null;
  readonly entries: ReadonlyArray<{
    readonly mint: string;
    readonly fetchedAt: number;
    readonly symbol: string;
    readonly decimals: number;
    readonly priceUsd: number | null;
    readonly priceFetchedAt: number | null;
  }>;
  readonly lastCheck: LastCheck | null;
}

const RAW_BY_PRESET: Record<RawPreset, string> = {
  valid: `[["mintA",{"fetchedAt":${BASE_NOW},"meta":{"symbol":"AAA","decimals":6,"priceUsd":1.25,"priceFetchedAt":${BASE_NOW}}}]]`,
  infinityFetchedAt: '[["mintA",{"fetchedAt":1e999,"meta":{"symbol":"AAA","decimals":6}}]]',
  futureFetchedAt: `[["mintA",{"fetchedAt":${BASE_NOW + TOKEN_META_HARD_TTL_MS * 100},"meta":{"symbol":"AAA","decimals":6}}]]`,
  infinityDecimals: `[["mintA",{"fetchedAt":${BASE_NOW},"meta":{"symbol":"AAA","decimals":1e999}}]]`,
  infinityPrice: `[["mintA",{"fetchedAt":${BASE_NOW},"meta":{"symbol":"AAA","decimals":6,"priceUsd":1e999}}]]`,
};

function snapshotEntries(entries: Map<string, CacheEntry>): Snap["entries"] {
  return [...entries.entries()].map(([mint, entry]) => ({
    mint,
    fetchedAt: entry.fetchedAt,
    symbol: entry.meta.symbol,
    decimals: entry.meta.decimals,
    priceUsd: entry.meta.priceUsd ?? null,
    priceFetchedAt: entry.meta.priceFetchedAt ?? null,
  }));
}

const metadataHost = host<App, Act, Reply, Snap>({
  open: () => ({
    now: BASE_NOW,
    loadedPreset: null,
    entries: new Map(),
    lastCheck: null,
  }),
  act: (app, action) => {
    if (action.op === "load") {
      app.entries = deserializeCache(RAW_BY_PRESET[action.preset]);
      app.loadedPreset = action.preset;
      app.lastCheck = null;
      return { op: "load" };
    }
    if (action.op === "advance") {
      const by =
        action.kind === "soft"
          ? TOKEN_META_SOFT_REFRESH_MS + 1
          : action.kind === "hard"
            ? TOKEN_META_HARD_TTL_MS + 1
            : TOKEN_META_HARD_TTL_MS * 10;
      app.now += by;
      return { op: "advance" };
    }
    const first = app.entries.values().next().value;
    if (first === undefined) {
      app.lastCheck = null;
      return { op: "checkStale" };
    }
    app.lastCheck = {
      preset: app.loadedPreset,
      fetchedAt: first.fetchedAt,
      stale: isStale(first.fetchedAt, app.now),
      refresh: shouldRefresh(first.fetchedAt, app.now),
      now: app.now,
    };
    return { op: "checkStale" };
  },
  observe: (app) => ({
    now: app.now,
    loadedPreset: app.loadedPreset,
    entries: snapshotEntries(app.entries),
    lastCheck: app.lastCheck,
  }),
});

function assertEntryValid(entry: Snap["entries"][number]): void {
  assert(
    Number.isFinite(entry.fetchedAt),
    "deserialized-fetchedAt-finite",
    `mint=${entry.mint} fetchedAt=${entry.fetchedAt}`,
  );
  assert(
    Number.isInteger(entry.decimals) && entry.decimals >= 0,
    "deserialized-decimals-valid",
    `mint=${entry.mint} decimals=${entry.decimals}`,
  );
  assert(
    entry.priceUsd === null || (Number.isFinite(entry.priceUsd) && entry.priceUsd >= 0),
    "deserialized-priceUsd-finite",
    `mint=${entry.mint} priceUsd=${entry.priceUsd}`,
  );
  assert(
    entry.priceFetchedAt === null || Number.isFinite(entry.priceFetchedAt),
    "deserialized-priceFetchedAt-finite",
    `mint=${entry.mint} priceFetchedAt=${entry.priceFetchedAt}`,
  );
}

function assertLastCheck(lastCheck: LastCheck): void {
  if (lastCheck.fetchedAt === null) return;
  if (lastCheck.fetchedAt > lastCheck.now) {
    assert(
      lastCheck.stale === true && lastCheck.refresh === true,
      "future-fetchedAt-treated-stale-and-refreshable",
      `now=${lastCheck.now} fetchedAt=${lastCheck.fetchedAt} stale=${String(lastCheck.stale)} refresh=${String(lastCheck.refresh)}`,
    );
  }
  if (lastCheck.now - lastCheck.fetchedAt > TOKEN_META_HARD_TTL_MS) {
    assert(
      lastCheck.stale === true,
      "entry-stale-after-hard-ttl",
      `now=${lastCheck.now} fetchedAt=${lastCheck.fetchedAt} stale=${lastCheck.stale}`,
    );
    assert(
      lastCheck.refresh === true,
      "entry-refresh-after-hard-ttl",
      `now=${lastCheck.now} fetchedAt=${lastCheck.fetchedAt} refresh=${lastCheck.refresh}`,
    );
  }
}

export default test<Act, undefined, { metadata: typeof metadataHost }>({
  id: "token-metadata-cache-persisted-finite-ttl",
  description: "deserialized cache entries must stay finite/valid and expire at the hard TTL",
  maxSteps: 4,
  hosts: { metadata: metadataHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "load", preset: "valid" }, 1),
      choice<Act>({ op: "load", preset: "infinityFetchedAt" }, 3),
      choice<Act>({ op: "load", preset: "futureFetchedAt" }, 3),
      choice<Act>({ op: "load", preset: "infinityDecimals" }, 2),
      choice<Act>({ op: "load", preset: "infinityPrice" }, 2),
      choice<Act>({ op: "advance", kind: "soft" }, 1),
      choice<Act>({ op: "advance", kind: "hard" }, 2),
      choice<Act>({ op: "advance", kind: "huge" }, 2),
      choice<Act>({ op: "checkStale" }, 2),
    ];
  },
  act(w, action) {
    w.hosts.metadata.send(action);
  },
  check(w) {
    const { entries, lastCheck } = w.snapshots.metadata;
    for (const entry of entries) assertEntryValid(entry);
    if (lastCheck !== null) assertLastCheck(lastCheck);
  },
});
