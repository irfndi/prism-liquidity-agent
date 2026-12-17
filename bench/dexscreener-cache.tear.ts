import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  clearDexscreenerCacheForTest,
  getDexscreenerPoolStats,
  setDexscreenerRequestIntervalMsForTest,
  type FetchLike,
} from "../engine/dexscreener-service.js";

const POOL = "pool-1";
const BASE_FEE_RATE = 0.0025;
const BASE_URL_A = "https://endpoint-a.example";
const BASE_URL_B = "https://endpoint-b.example";
const VOLUME_A = 1_000;
const TVL_A = 100_000;
const VOLUME_B = 2_000;
const TVL_B = 200_000;

type Endpoint = "a" | "b";

type Act = { op: "fetch"; endpoint: Endpoint } | { op: "clear" };

type Reply = { op: Act["op"] };

interface LastResult {
  readonly endpoint: Endpoint;
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number;
  readonly basePriceUsd: number | null;
}

interface App {
  callsA: number;
  callsB: number;
  last: LastResult | null;
}

interface Snap {
  readonly callsA: number;
  readonly callsB: number;
  readonly last: LastResult | null;
}

function endpointResponse(endpoint: Endpoint): Response {
  const payload =
    endpoint === "a"
      ? {
          pairs: [
            {
              volume: { h24: VOLUME_A },
              liquidity: { usd: TVL_A },
              priceUsd: "1.0",
              priceNative: "1.0",
            },
          ],
        }
      : {
          pairs: [
            {
              volume: { h24: VOLUME_B },
              liquidity: { usd: TVL_B },
              priceUsd: "2.0",
              priceNative: "1.0",
            },
          ],
        };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const dexHost = host<App, Act, Reply, Snap>({
  open: () => {
    clearDexscreenerCacheForTest();
    setDexscreenerRequestIntervalMsForTest(0);
    return { callsA: 0, callsB: 0, last: null };
  },
  act: async (app, action) => {
    if (action.op === "clear") {
      clearDexscreenerCacheForTest();
      app.last = null;
      return { op: "clear" };
    }
    const endpoint = action.endpoint;
    const fetchImpl: FetchLike = async () => {
      if (endpoint === "a") app.callsA += 1;
      else app.callsB += 1;
      return endpointResponse(endpoint);
    };
    const result = await getDexscreenerPoolStats(POOL, {
      baseFeeRate: BASE_FEE_RATE,
      baseUrl: endpoint === "a" ? BASE_URL_A : BASE_URL_B,
      timeoutMs: 5_000,
      fetchImpl,
    });
    app.last =
      result === null
        ? null
        : {
            endpoint,
            tvlUsd: result.tvlUsd,
            volume24hUsd: result.volume24hUsd,
            basePriceUsd: result.basePriceUsd,
          };
    return { op: "fetch" };
  },
  observe: (app) => ({
    callsA: app.callsA,
    callsB: app.callsB,
    last: app.last,
  }),
});

export default test<Act, undefined, { dex: typeof dexHost }>({
  id: "dexscreener-pool-stats-cache-endpoint-key",
  description: "pool-stats cache hits must match the requested baseUrl endpoint",
  maxSteps: 3,
  hosts: { dex: dexHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "fetch", endpoint: "a" }, 3),
      choice<Act>({ op: "fetch", endpoint: "b" }, 3),
      choice<Act>({ op: "clear" }, 1),
    ];
  },
  act(w, action) {
    w.hosts.dex.send(action);
  },
  check(w) {
    const { last } = w.snapshots.dex;
    if (last === null) return;
    const expected =
      last.endpoint === "a"
        ? { volume: VOLUME_A, tvl: TVL_A, basePrice: 1 }
        : { volume: VOLUME_B, tvl: TVL_B, basePrice: 2 };
    assert(
      last.volume24hUsd === expected.volume &&
        last.tvlUsd === expected.tvl &&
        last.basePriceUsd === expected.basePrice,
      "cached-stats-match-requested-endpoint",
      `requested endpoint ${last.endpoint} but got ${JSON.stringify(last)} (expected volume=${expected.volume}, tvl=${expected.tvl}, basePrice=${expected.basePrice})`,
    );
  },
});
