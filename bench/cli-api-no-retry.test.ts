import { afterEach, describe, expect, it, vi } from "vitest";
import { prismApiGet, prismApiPost } from "../cli/api.js";

describe("Prism API client non-2xx behavior", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("makes a single POST attempt on 429 and surfaces the status", async () => {
    vi.stubEnv("PRISM_API_URL", "https://api.example.test");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "Rate limit exceeded. Try again later." }), {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "Content-Type": "application/json" },
      }),
    );

    const result = await prismApiPost("/v1/installs/ping", { event: "dev_start" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, status: 429 });
  });

  it("makes a single GET attempt on 503 and surfaces the status", async () => {
    vi.stubEnv("PRISM_API_URL", "https://api.example.test");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("unavailable", { status: 503, statusText: "Unavailable" }));

    const result = await prismApiGet("/v1/whoami", { apiKey: "sk-test-key" });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, status: 503 });
  });
});
