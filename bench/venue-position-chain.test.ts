import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { createDatabase } from "../engine/db.js";
import { createPositionStore } from "../engine/db/positions.js";
import { venueById } from "../engine/venue.js";
import { makePosition } from "./helpers.js";

describe("position writes thread chainId from the venue descriptor", () => {
  it("persists the descriptor chain for a venue-specific position row", () => {
    const db = createDatabase(":memory:");
    try {
      const store = createPositionStore(db);
      const position = {
        ...makePosition({
          positionId: "venue-chain-test",
          lowerBinId: 0,
          upperBinId: 10,
        }),
        venue: "raydium-clmm" as const,
      };
      Effect.runSync(store.savePosition(position));
      expect(
        db
          .query("SELECT venue, chain_id FROM positions WHERE position_id = 'venue-chain-test'")
          .get(),
      ).toEqual({ venue: "raydium-clmm", chain_id: venueById("raydium-clmm").chainId });
    } finally {
      db.close();
    }
  });
});
