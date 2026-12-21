import { afterEach, describe, expect, it, vi } from "vitest";

// The harness caches its resolved exe at module scope, so each case needs a
// fresh module graph (vi.resetModules + dynamic import) with the env set
// before the first isLeanAvailable() call.
const MISSING_BIN = "/nonexistent/prism-kernels-for-test";

function setLeanEnv(required: boolean): void {
  process.env.LEAN_BIN = MISSING_BIN;
  if (required) {
    process.env.LEAN_PARITY_REQUIRED = "1";
  } else {
    delete process.env.LEAN_PARITY_REQUIRED;
  }
}

afterEach(() => {
  delete process.env.LEAN_BIN;
  delete process.env.LEAN_PARITY_REQUIRED;
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("lean-parity harness availability", () => {
  it("warns exactly once (not silently) when prism-kernels is missing locally", async () => {
    setLeanEnv(false);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.resetModules();
    const harness = await import("./lean-parity-harness.js");

    expect(harness.isLeanAvailable()).toBe(false);
    expect(harness.isLeanAvailable()).toBe(false);

    const leanWarnings = write.mock.calls.filter((call) =>
      String(call[0] ?? "").startsWith("[lean-parity] WARNING"),
    );
    expect(leanWarnings).toHaveLength(1);
    expect(String(leanWarnings[0]?.[0] ?? "")).toContain("SKIPPED");
  });

  it("fails closed without the local warning when LEAN_PARITY_REQUIRED=1 (CI behavior)", async () => {
    setLeanEnv(true);
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.resetModules();
    const harness = await import("./lean-parity-harness.js");

    expect(() => harness.isLeanAvailable()).toThrow(/LEAN_PARITY_REQUIRED=1/);
    expect(write).not.toHaveBeenCalled();
  });
});
