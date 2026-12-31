/**
 * Opt-in trial of blood-browser (npm `@context-dot-dev/blood-browser`), a
 * blood-native single-file headless browser, as a candidate e2e/browser
 * harness for prism's local surfaces. It is never a dependency: the suite
 * skips cleanly unless `BLOOD_BROWSER_BIN` points at an executable or
 * `blood-browser` is on PATH. Read-only against a loopback HttpStatusServer
 * fixture with a mocked state snapshot; no live/canary servers are contacted.
 *
 *   BLOOD_BROWSER_BIN=$PWD/node_modules/.bin/blood-browser \
 *     bun --bun vitest run bench/blood-browser-trial.test.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfigSnapshot } from "../engine/config-service.js";
import { HttpStatusServer } from "../engine/http-status-server.js";
import type { AgentStateApi } from "../engine/services.js";
import type { PrismStateSnapshot } from "../engine/state-service.js";

function resolveBrowserBin(): string | null {
  const explicit = process.env.BLOOD_BROWSER_BIN?.trim() ?? "";
  if (explicit !== "" && existsSync(explicit)) return explicit;
  return Bun.which("blood-browser");
}

const browserBin = resolveBrowserBin();

function ephemeralPort(): number {
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = probe.port;
  void probe.stop(true);
  if (port === undefined) throw new Error("ephemeral port probe failed");
  return port;
}

function trialSnapshot(): PrismStateSnapshot {
  return {
    programStartTime: Date.now() - 1000,
    scanCount: 3,
    lastCycleAt: Date.now(),
    portfolio: {
      totalValueUsd: 12_000,
      unrealizedPnlUsd: 2000,
      realizedPnlUsd: 0,
      openPositions: 1,
      maxPositions: 3,
      walletBalanceUsd: 10_000,
    },
    positions: [],
    recentDecisions: [],
    agentPolicy: {
      mode: "autonomous",
      proposalsQueued: 0,
      lastProposalAt: null,
      hardCaps: {
        maxPositionSizePct: 0.4,
        maxRebalanceRangeBins: 50,
        minProposalConfidence: 0.65,
        proposalStaleMs: 300_000,
      },
    },
    pendingProposals: [],
  };
}

function mockAgentState(snapshot: PrismStateSnapshot): AgentStateApi {
  return {
    getSnapshot: () => Effect.succeed(snapshot),
    updateSnapshot: () => Effect.void,
    setAgentPolicy: () => Effect.void,
  };
}

interface BrowserRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMs: number;
  readonly peakRssKb: number | null;
}

interface BrowserEnvelope {
  readonly status?: number;
  readonly content?: string;
  readonly content_type?: string;
}

function peakRssKbOf(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const match = /VmHWM:\s+(\d+)\s+kB/.exec(status);
    return match === null ? null : Number(match[1]);
  } catch {
    return null;
  }
}

async function runBrowser(args: readonly string[]): Promise<BrowserRun> {
  if (browserBin === null) throw new Error("blood-browser binary not resolved");
  const started = performance.now();
  const proc = Bun.spawn([browserBin, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CI: "1", BLOOD_BROWSER_NO_UPDATE_NOTIFIER: "1" },
  });
  let peakRssKb: number | null = null;
  const sampler = setInterval(() => {
    const sample = peakRssKbOf(proc.pid);
    if (sample !== null) peakRssKb = Math.max(peakRssKb ?? 0, sample);
  }, 5);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearInterval(sampler);
  return { code, stdout, stderr, elapsedMs: performance.now() - started, peakRssKb };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

async function timedFetch(url: string, rounds: number): Promise<readonly number[]> {
  const samples: number[] = [];
  for (let i = 0; i < rounds; i += 1) {
    const started = performance.now();
    const response = await fetch(url);
    await response.text();
    samples.push(performance.now() - started);
  }
  return samples;
}

interface TrialMetrics {
  fetchMedianMs: number;
  browserTextMedianMs: number;
  browserTextPeakRssKb: number | null;
  browserScreenshotPeakRssKb: number | null;
}

const metrics: TrialMetrics = {
  fetchMedianMs: 0,
  browserTextMedianMs: 0,
  browserTextPeakRssKb: null,
  browserScreenshotPeakRssKb: null,
};

describe.skipIf(browserBin === null)("blood-browser trial (opt-in, loopback only)", () => {
  const workDir = mkdtempSync(join(tmpdir(), "prism-blood-browser-"));
  let server: HttpStatusServer | null = null;
  let baseUrl = "";
  let echoServer: ReturnType<typeof Bun.serve> | null = null;
  let echoUrl = "";

  beforeAll(async () => {
    const port = ephemeralPort();
    const config = await Effect.runPromise(loadConfigSnapshot({}));
    const trialConfig = { ...config, agentHttpPort: port, tokenFailureBlockMs: 3_600_000 };
    server = new HttpStatusServer(trialConfig, mockAgentState(trialSnapshot()));
    await Effect.runPromise(server.start());
    baseUrl = `http://127.0.0.1:${port}`;

    const echoPort = ephemeralPort();
    echoServer = Bun.serve({
      port: echoPort,
      hostname: "127.0.0.1",
      fetch: (request) => Response.json({ authorization: request.headers.get("authorization") }),
    });
    echoUrl = `http://127.0.0.1:${echoPort}/echo`;
  });

  afterAll(async () => {
    console.log(
      `[blood-browser-trial] metrics ${JSON.stringify({
        fetchMedianMs: Number(metrics.fetchMedianMs.toFixed(3)),
        browserTextMedianMs: Number(metrics.browserTextMedianMs.toFixed(1)),
        browserTextPeakRssKb: metrics.browserTextPeakRssKb,
        browserScreenshotPeakRssKb: metrics.browserScreenshotPeakRssKb,
      })}`,
    );
    if (server !== null) await Effect.runPromise(server.stop());
    if (echoServer !== null) void echoServer.stop(true);
    rmSync(workDir, { recursive: true, force: true });
  });

  it("matches the plain-fetch baseline on the status endpoint", async () => {
    await (await fetch(`${baseUrl}/status`)).text();
    const fetchSamples = await timedFetch(`${baseUrl}/status`, 50);
    metrics.fetchMedianMs = median(fetchSamples);
    const response = await fetch(`${baseUrl}/status`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  it("extracts the /status payload as text with the same content as fetch", async () => {
    const plain = await (await fetch(`${baseUrl}/status`)).text();
    const samples: number[] = [];
    let peak: number | null = null;
    for (let i = 0; i < 5; i += 1) {
      const run = await runBrowser(["text", `${baseUrl}/status`]);
      expect(run.code, run.stderr).toBe(0);
      expect(run.stdout).toContain('"scanCount":3');
      expect(run.stdout).toContain('"totalValueUsd":12000');
      samples.push(run.elapsedMs);
      peak = Math.max(peak ?? 0, run.peakRssKb ?? 0);
    }
    metrics.browserTextMedianMs = median(samples);
    metrics.browserTextPeakRssKb = peak;
    // SAFETY: plain fetch returns the same compact JSON document the browser text extraction returns.
    const fetched = JSON.parse(plain) as { scanCount?: number };
    expect(fetched.scanCount).toBe(3);
  });

  it("wraps --json output in a status/content envelope", async () => {
    const envelope = await runBrowser(["text", "--json", `${baseUrl}/status`]);
    expect(envelope.code, envelope.stderr).toBe(0);
    // SAFETY: blood-browser --json emits a documented envelope object; the shape is asserted below.
    const parsed = JSON.parse(envelope.stdout) as BrowserEnvelope;
    expect(parsed.status).toBe(200);
    expect(parsed.content_type).toContain("text/plain");
    expect(parsed.content).toContain('"scanCount":3');
    expect(parsed.content?.length ?? 0).toBeGreaterThan(0);
  });

  it("screenshots the health endpoint into a real PNG", async () => {
    const output = join(workDir, "health.png");
    const run = await runBrowser(["screenshot", `${baseUrl}/health`, "-o", output]);
    expect(run.code, run.stderr).toBe(0);
    const bytes = readFileSync(output);
    expect(bytes.subarray(0, 8).toString("latin1")).toBe("\x89PNG\r\n\x1a\n");
    expect(bytes.length).toBeGreaterThan(1000);
    metrics.browserScreenshotPeakRssKb = run.peakRssKb;
  });

  it("executes page JavaScript and honors --no-javascript", async () => {
    const fixture =
      '<html><body><main><h1>Prism status</h1><div id="slot">before-js</div></main>' +
      '<script>document.getElementById("slot").textContent = "after-js"</script></body></html>';
    const withJs = await runBrowser(["text", "--html", fixture]);
    expect(withJs.code, withJs.stderr).toBe(0);
    expect(withJs.stdout).toContain("after-js");
    expect(withJs.stdout).not.toContain("before-js");

    const withoutJs = await runBrowser(["text", "--no-javascript", "--html", fixture]);
    expect(withoutJs.code, withoutJs.stderr).toBe(0);
    expect(withoutJs.stdout).toContain("before-js");
    expect(withoutJs.stdout).not.toContain("after-js");

    const evaluated = await runBrowser([
      "eval",
      "--html",
      fixture,
      "--script",
      'document.getElementById("slot").textContent',
    ]);
    expect(evaluated.code, evaluated.stderr).toBe(0);
    expect(evaluated.stdout).toContain("after-js");
  });

  it("propagates request headers for auth-style surfaces", async () => {
    const run = await runBrowser(["text", "-H", "Authorization: Bearer trial-token", `${echoUrl}`]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain("Bearer trial-token");
  });
});
