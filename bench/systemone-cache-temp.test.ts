import { describe, expect, it } from "vitest";
import { cacheTempPath } from "../engine/cache-temp-path.js";

describe("cacheTempPath", () => {
  it("returns a distinct temp file per write so concurrent writers cannot collide", () => {
    const cachePath = "/tmp/models-dev-cache.json";
    const first = cacheTempPath(cachePath);
    const second = cacheTempPath(cachePath);
    expect(first).not.toBe(second);
    expect(first.startsWith(`${cachePath}.`)).toBe(true);
    expect(first.endsWith(".tmp")).toBe(true);
  });
});
