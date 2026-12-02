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

  it("returns null for malformed data, HTTP failure, or a missing key", async () => {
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

    const fetchImpl = vi.fn();
    const missingKey = createPythHistoricalPriceBook({ apiKey: "", fetchImpl });
    expect(await missingKey.getPriceUsd(SOL_MINT, TIMESTAMP_MS)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
