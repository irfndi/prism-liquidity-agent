import { describe, expect, it, vi } from "vitest";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { PYTH_FEED_IDS } from "../engine/pyth-price-service.js";
import { createPythHistoricalPriceBook } from "../engine/pyth-historical-price.js";

const TIMESTAMP_MS = 1_800_000_123_000;
const PUBLISH_TIME_SEC = 1_800_000_100;

function body(feedId: string = PYTH_FEED_IDS.SOL, publishTime = PUBLISH_TIME_SEC) {
  return [
    {
      parsed: [
        {
          id: feedId,
          price: { price: "123456789", expo: -6, publish_time: publishTime },
        },
      ],
    },
  ];
}

describe("Pyth historical price book", () => {
  it("prices a known mint at the latest update before the requested time", async () => {
    const fetchImpl = vi.fn(async () => Response.json(body()));
    const book = createPythHistoricalPriceBook({ apiKey: "secret", fetchImpl });
    const price = await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS);
    expect(price).toMatchObject({
      mint: SOL_MINT,
      feedId: PYTH_FEED_IDS.SOL,
      priceUsd: 123.456789,
      requestedPublishTimeSec: 1_800_000_123,
      publishTimeMs: PUBLISH_TIME_SEC * 1000,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("caches a feed and timestamp", async () => {
    const fetchImpl = vi.fn(async () => Response.json(body()));
    const book = createPythHistoricalPriceBook({ apiKey: "secret", fetchImpl });
    await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS);
    await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("supports USDC and rejects an unknown mint without a request", async () => {
    const fetchImpl = vi.fn(async () => Response.json(body(PYTH_FEED_IDS.USDC)));
    const book = createPythHistoricalPriceBook({ apiKey: "secret", fetchImpl });
    expect(await book.getPriceUsd(USDC_MINT, TIMESTAMP_MS)).not.toBeNull();
    expect(await book.getPriceUsd("unknown-mint", TIMESTAMP_MS)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns null when the update falls outside the one-minute window", async () => {
    const fetchImpl = vi.fn(async () => Response.json(body(PYTH_FEED_IDS.SOL, 1_800_000_000)));
    const book = createPythHistoricalPriceBook({ apiKey: "secret", fetchImpl });
    expect(await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS)).toBeNull();
  });

  it("does not cache a transient failure forever — the next call retries", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? new Response("down", { status: 503 }) : Response.json(body());
    });
    const book = createPythHistoricalPriceBook({ apiKey: "secret", fetchImpl });
    expect(await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS)).toBeNull();
    const retried = await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS);
    expect(retried?.priceUsd).toBeCloseTo(123.456789, 6);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // The recovered price IS cached.
    await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("bounds the cache — oldest seconds evict, newest stays", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
      const match = /\/price\/(\d+)\/(\d+)/.exec(url);
      const start = Number(match?.[1] ?? 0);
      const interval = Number(match?.[2] ?? 0);
      return Response.json(body(PYTH_FEED_IDS.SOL, start + interval - 1));
    });
    const book = createPythHistoricalPriceBook({ apiKey: "secret", fetchImpl });
    const total = 4200;
    for (let i = 0; i < total; i++) {
      await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS + i * 1000);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(total);
    // Newest second still cached.
    await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS + (total - 1) * 1000);
    expect(fetchImpl).toHaveBeenCalledTimes(total);
    // Oldest second evicted → refetch proves the bound.
    await book.getPriceUsd(SOL_MINT, TIMESTAMP_MS);
    expect(fetchImpl).toHaveBeenCalledTimes(total + 1);
  });

  it("prices keyless when no API key is configured (unauthenticated request, no header)", async () => {
    const fetchImpl = vi.fn(async (..._args: unknown[]) => Response.json(body()));
    const keyless = createPythHistoricalPriceBook({ apiKey: "", fetchImpl });
    const price = await keyless.getPriceUsd(SOL_MINT, TIMESTAMP_MS);
    expect(price?.priceUsd).toBeCloseTo(123.456789, 6);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]).toBeUndefined();
  });

  it("returns null for malformed data or HTTP failure", async () => {
    const malformed = createPythHistoricalPriceBook({
      apiKey: "secret",
      fetchImpl: async () => Response.json({ parsed: [{}] }),
    });
    expect(await malformed.getPriceUsd(SOL_MINT, TIMESTAMP_MS)).toBeNull();

    const failed = createPythHistoricalPriceBook({
      apiKey: "secret",
      fetchImpl: async () => new Response("down", { status: 503 }),
    });
    expect(await failed.getPriceUsd(SOL_MINT, TIMESTAMP_MS)).toBeNull();
  });
});
