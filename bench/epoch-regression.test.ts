import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  DEPLOY_EPOCH_THRESHOLDS,
  evaluateEpochRegression,
  type CurrentEpochRegression,
  type DeployEpochClosedRow,
} from "../engine/deploy-epochs.js";
import {
  readCurrentEpochRegressionStatus,
  readEpochRegressionDetail,
  watchCurrentEpochRegression,
  type EpochRegressionDetail,
} from "../engine/epoch-regression.js";
import {
  buildEpochRegressionIssuePayload,
  fileEpochRegressionIssue,
} from "../engine/epoch-regression-report.js";

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const H = 3_600_000;

interface FakePositionEvent {
  readonly event: string;
  readonly metadata: string | null;
}

function position(
  index: number,
  overrides: Partial<DeployEpochClosedRow> = {},
): DeployEpochClosedRow {
  const openedAt = overrides.timestamp ?? T0;
  return {
    positionId: `pos-${index}`,
    poolAddress: `pool-${index}`,
    timestamp: openedAt,
    closedAt: openedAt + H,
    realizedPnlUsd: 1,
    depositedUsd: 20,
    cumulativeFeesClaimedUsd: 0.5,
    cumulativeRewardsClaimedUsd: 0,
    ...overrides,
  };
}

function wins(count: number, openedAt: number, pnl = 2): DeployEpochClosedRow[] {
  return Array.from({ length: count }, (_, index) =>
    position(index, { timestamp: openedAt + index * 60_000, realizedPnlUsd: pnl }),
  );
}

function losses(count: number, openedAt: number, pnl = -2): DeployEpochClosedRow[] {
  return Array.from({ length: count }, (_, index) =>
    position(count + index, { timestamp: openedAt + index * 60_000, realizedPnlUsd: pnl }),
  );
}

function marker(id: string, startedAtMs: number) {
  return JSON.stringify({
    epochId: id,
    prismVersion: "0.21.0",
    gitSha: `abc1234${id}`,
    bundleSha: `bundle-${id}`,
    startedAtMs,
  });
}

function configEvent(
  id: string,
  timestamp: number,
  appliedAt: number,
  changes: Array<{ key: string; from: string | null; to: string | null }>,
) {
  return JSON.stringify({
    id,
    timestamp,
    appliedAt,
    prismVersion: "0.21.0",
    configVersion: 3,
    configHash: `hash-${id}`,
    source: "hot-reload",
    label: `change-${id}`,
    changes,
    snapshot: {},
  });
}

function fakeDb(input: {
  readonly positions: ReadonlyArray<DeployEpochClosedRow>;
  readonly metadata: ReadonlyArray<[string, string]>;
  readonly events?: ReadonlyMap<string, ReadonlyArray<FakePositionEvent>>;
}) {
  const store = new Map(input.metadata);
  return {
    store,
    db: {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...store.entries()].filter(([key]) => key.startsWith(prefix)))),
      getClosedPositions: () => Effect.succeed(input.positions),
      getMetadata: (key: string) => Effect.succeed(store.get(key) ?? null),
      setMetadata: (key: string, value: string) =>
        Effect.sync(() => {
          store.set(key, value);
        }),
      deleteMetadata: (key: string) =>
        Effect.sync(() => {
          store.delete(key);
        }),
      getPositionEventsByPosition: (positionId: string) =>
        Effect.succeed(input.events?.get(positionId) ?? []),
    },
  };
}

function recorders() {
  const warnings: Array<{ category: string; content: string }> = [];
  const alerts: Array<{ type: string; severity: string; message: string; data?: unknown }> = [];
  return {
    warnings,
    alerts,
    memory: {
      upsert: (entry: { category: string; content: string }) =>
        Effect.sync(() => {
          warnings.push({ category: entry.category, content: entry.content });
        }),
    },
    alert: {
      sendAlert: (alert: { type: string; severity: string; message: string; data?: unknown }) =>
        Effect.sync(() => {
          alerts.push(alert);
        }),
    },
  };
}

function runStatus(
  db: Parameters<typeof readCurrentEpochRegressionStatus>[0],
): Promise<CurrentEpochRegression> {
  return Effect.runPromise(readCurrentEpochRegressionStatus(db));
}

describe("epoch regression shared thresholds", () => {
  it("uses the one exported constant set", () => {
    expect(DEPLOY_EPOCH_THRESHOLDS).toEqual({
      minPricedTrades: 5,
      winRateDropPp: 10,
      pnlDropRelative: 0.5,
      pnlDropMinUsd: 5,
    });
    expect(
      evaluateEpochRegression(
        { pricedTrades: 5, winRatePct: 20, netRealizedPnlUsd: 0 },
        { pricedTrades: 5, winRatePct: 60, netRealizedPnlUsd: 10 },
      ),
    ).toEqual({ flagged: true, reasons: ["winrate-drop", "net-pnl-drop"] });
  });
});

describe("deploy epoch regression watch", () => {
  it("raises exactly one warning + alert per epoch, never duplicates on re-evaluation", async () => {
    const metadata: Array<[string, string]> = [
      ["deploy_epoch:e1", marker("e1", T0)],
      ["deploy_epoch:e2", marker("e2", T0 + 10 * H)],
    ];
    const positions = [...wins(5, T0 + H), ...losses(5, T0 + 11 * H)];
    const { db } = fakeDb({ positions, metadata });
    const r = recorders();

    const first = await Effect.runPromise(
      watchCurrentEpochRegression({ db, memory: r.memory, alert: r.alert }),
    );
    expect(first.raised).toEqual(["deploy"]);
    expect(first.status).toMatchObject({
      tripped: true,
      epoch: "e2",
      epochType: "deploy",
      metric: "winrate-drop",
    });
    expect(first.status.delta).toBeCloseTo(-100, 5);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]?.category).toBe("warning");
    expect(r.warnings[0]?.content).toContain("deploy epoch e2");
    expect(r.warnings[0]?.content).toContain("thresholds:");
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]?.type).toBe("epoch_regression");
    expect(r.alerts[0]?.message).toContain("Deploy epoch e2");

    const again = await Effect.runPromise(
      watchCurrentEpochRegression({ db, memory: r.memory, alert: r.alert }),
    );
    expect(again.raised).toEqual([]);
    expect(r.warnings).toHaveLength(1);
    expect(r.alerts).toHaveLength(1);
    expect((await runStatus(db)).tripped).toBe(true);
  });

  it("raises nothing for a healthy epoch", async () => {
    const metadata: Array<[string, string]> = [
      ["deploy_epoch:e1", marker("e1", T0)],
      ["deploy_epoch:e2", marker("e2", T0 + 10 * H)],
    ];
    const positions = [...wins(5, T0 + H, 1), ...wins(5, T0 + 11 * H, 2)];
    const { db } = fakeDb({ positions, metadata });
    const r = recorders();
    const result = await Effect.runPromise(
      watchCurrentEpochRegression({ db, memory: r.memory, alert: r.alert }),
    );
    expect(result.raised).toEqual([]);
    expect(result.status.tripped).toBe(false);
    expect(r.warnings).toHaveLength(0);
    expect(r.alerts).toHaveLength(0);
  });
});

describe("config epoch regression watch", () => {
  it("compares applied config epochs by ENTRY time and names the config epoch", async () => {
    const metadata: Array<[string, string]> = [
      ["config_history:c1", configEvent("c1", T0, T0, [{ key: "A", from: null, to: "1" }])],
      [
        "config_history:c2",
        configEvent("c2", T0 + 8 * H, T0 + 8 * H, [{ key: "A", from: "1", to: "2" }]),
      ],
    ];
    // Entry-time attribution: positions opened in c1 vs c2, all closed later.
    const positions = [...wins(5, T0 + H), ...losses(5, T0 + 9 * H)];
    const { db } = fakeDb({ positions, metadata });
    const r = recorders();
    const result = await Effect.runPromise(
      watchCurrentEpochRegression({ db, memory: r.memory, alert: r.alert }),
    );
    expect(result.raised).toEqual(["config"]);
    expect(result.status).toMatchObject({
      tripped: true,
      epoch: "c2",
      epochType: "config",
      metric: "winrate-drop",
    });
    expect(r.alerts[0]?.message).toContain("Config epoch c2");
    expect(r.warnings[0]?.content).toContain("config epoch c2");
  });
});

describe("epoch regression evidence payload", () => {
  function detailWithEvidence(evidence: EpochRegressionDetail["evidence"]): EpochRegressionDetail {
    return {
      status: {
        tripped: true,
        epoch: "e2",
        epochType: "deploy",
        epochIndex: 2,
        metric: "winrate-drop",
        delta: -100,
        reasons: ["winrate-drop"],
      },
      epoch: {
        kind: "deploy",
        id: "e2",
        index: 2,
        startedAtMs: T0 + 10 * H,
        prismVersion: "0.21.0",
        gitSha: "abc1234deadbeef",
        bundleSha: "bundle-e2",
        configVersion: null,
        source: null,
        label: null,
        changes: [],
      },
      metric: "winrate-drop",
      delta: -100,
      thresholds: DEPLOY_EPOCH_THRESHOLDS,
      current: {
        closedTrades: evidence.length,
        pricedTrades: 5,
        unpricedTrades: 1,
        wins: 0,
        losses: 5,
        neutrals: 0,
        winRatePct: 0,
        netRealizedPnlUsd: -10,
        claimedFeesUsd: 1,
        claimedRewardsUsd: 0,
      },
      previous: {
        closedTrades: 5,
        pricedTrades: 5,
        unpricedTrades: 0,
        wins: 5,
        losses: 0,
        neutrals: 0,
        winRatePct: 100,
        netRealizedPnlUsd: 10,
        claimedFeesUsd: 1,
        claimedRewardsUsd: 0,
      },
      evidence,
      totalEvidenceRows: evidence.length,
    };
  }

  it("builds a deduped, redacted, bounded payload with honest missing-field labels", async () => {
    const metadata: Array<[string, string]> = [
      ["deploy_epoch:e1", marker("e1", T0)],
      ["deploy_epoch:e2", marker("e2", T0 + 10 * H)],
    ];
    const positions = [
      ...wins(5, T0 + H),
      position(50, {
        timestamp: T0 + 11 * H,
        closedAt: T0 + 11 * H + H,
        realizedPnlUsd: null,
      }),
      ...losses(5, T0 + 12 * H),
    ];
    const events = new Map<string, ReadonlyArray<FakePositionEvent>>([
      [
        "pos-5",
        [
          {
            event: "EXIT",
            metadata: JSON.stringify({
              exitReason:
                "see " +
                ["https://rpc.example.com", "secret-key?apiKey=", "super", "secret", "123"].join(
                  "/",
                ),
            }),
          },
        ],
      ],
    ]);
    const { db } = fakeDb({ positions, metadata, events });
    const detail = await Effect.runPromise(readEpochRegressionDetail(db));
    const payload = buildEpochRegressionIssuePayload(detail);

    expect(payload.dedupeKey).toBe("prism-epoch-regression:deploy:e2");
    expect(payload.marker).toBe("<!-- prism-epoch-regression:deploy:e2 -->");
    expect(payload.title).toContain("prism-epoch-regression:deploy:e2");
    expect(payload.body).toContain("unpriced (not scored)");
    expect(payload.body).toContain("unreported (not recorded)");
    expect(payload.body).not.toContain(["super", "secret", "123"].join(""));
    expect(payload.body).not.toContain("/" + ["secret", "key"].join("-"));
    expect(payload.body).not.toContain("rpc.example.com");
    expect(payload.body.length).toBeLessThan(55_000);
  });

  it("bounds a large evidence table under the GitHub body limit", () => {
    const evidence = Array.from({ length: 200 }, (_, index) => ({
      positionId: `pos-${index}`,
      poolAddress: `pool-${index}`,
      closedAtMs: T0 + index * 60_000,
      realizedPnlUsd: index % 2 === 0 ? -2.5 : null,
      closeReason: `reason-${index} ${"x".repeat(400)}`,
    }));
    const payload = buildEpochRegressionIssuePayload(detailWithEvidence(evidence));
    expect(payload.body.length).toBeLessThanOrEqual(55_000);
    expect(payload.totalEvidenceRows).toBe(200);
    expect(payload.evidenceRows).toBeLessThan(200);
    expect(payload.truncatedEvidence).toBe(true);
  });

  it("redacts URL credentials and tokens but keeps numeric evidence", () => {
    const keyA = ["secret", "12345678"].join("");
    const keyB = ["abcdef", "12345678"].join("");
    const param = ["x-api", "key"].join("-");
    const payload = buildEpochRegressionIssuePayload(
      detailWithEvidence([
        {
          positionId: "pos-redact",
          poolAddress: "pool-redact",
          closedAtMs: T0,
          realizedPnlUsd: -12.5,
          closeReason: `net -$12.50 https://api.example.com/abc?${param}=${keyA} ${["to", "ken"].join("")}=${keyB}`,
        },
      ]),
    );
    expect(payload.body).toContain("$-12.50");
    expect(payload.body).not.toContain(keyA);
    expect(payload.body).not.toContain(keyB);
    expect(payload.body).not.toContain("/abc");
    expect(payload.body).not.toContain("api.example.com");
  });

  it("fails with an actionable message when unauthenticated and never silently no-ops", async () => {
    const detail = detailWithEvidence([]);
    const result = await fileEpochRegressionIssue(detail, {
      runner: () => ({ ok: false, error: "not logged in" }),
      env: {},
    });
    expect(result.ok).toBe(false);
    expect(result.filed).toBe(false);
    expect(result.mode).toBe("unauthenticated");
    expect(result.remediation).toContain("gh auth login");

    const dry = await fileEpochRegressionIssue(detail, { dryRun: true });
    expect(dry.mode).toBe("dry_run");
    expect(dry.payload.dedupeKey).toBe("prism-epoch-regression:deploy:e2");
  });

  it("comments on the existing issue for the same epoch instead of opening a second", async () => {
    const detail = detailWithEvidence([]);
    const calls: string[][] = [];
    const result = await fileEpochRegressionIssue(detail, {
      runner: (args) => {
        calls.push([...args]);
        if (args[0] === "auth") return { ok: true, stdout: "logged in" };
        if (args[1] === "list") {
          return {
            ok: true,
            stdout: JSON.stringify([
              {
                number: 42,
                title: "[epoch-regression] prism-epoch-regression:deploy:e2",
                url: "https://github.com/irfndi/prism-liquidity-agent/issues/42",
              },
            ]),
          };
        }
        if (args[1] === "view") {
          return { ok: true, stdout: JSON.stringify({ body: "", comments: [] }) };
        }
        return { ok: true, stdout: "" };
      },
      env: {},
    });
    expect(result).toMatchObject({
      ok: true,
      filed: true,
      mode: "commented",
      issueUrl: "https://github.com/irfndi/prism-liquidity-agent/issues/42",
    });
    expect(
      calls.some((args) => args[0] === "issue" && args[1] === "comment" && args[2] === "42"),
    ).toBe(true);
    expect(calls.some((args) => args[0] === "issue" && args[1] === "create")).toBe(false);
  });
  it("does not comment again when the existing issue/comment already carries the marker", async () => {
    const detail = detailWithEvidence([]);
    const calls: string[][] = [];
    const result = await fileEpochRegressionIssue(detail, {
      runner: (args) => {
        calls.push([...args]);
        if (args[0] === "auth") return { ok: true, stdout: "logged in" };
        if (args[1] === "list") {
          return {
            ok: true,
            stdout: JSON.stringify([
              {
                number: 42,
                title: "[epoch-regression] prism-epoch-regression:deploy:e2",
                url: "https://github.com/irfndi/prism-liquidity-agent/issues/42",
              },
            ]),
          };
        }
        if (args[1] === "view") {
          return {
            ok: true,
            stdout: JSON.stringify({
              body: "<!-- prism-epoch-regression:deploy:e2 -->",
              comments: [],
            }),
          };
        }
        return { ok: true, stdout: "" };
      },
      env: {},
    });
    expect(result).toMatchObject({
      ok: true,
      filed: false,
      mode: "already_filed",
      issueUrl: "https://github.com/irfndi/prism-liquidity-agent/issues/42",
    });
    expect(calls.some((args) => args[1] === "comment")).toBe(false);
  });
  it("public issue snapshot contains no wallet address, tx signature, key-shaped URL, or server hostname", () => {
    const wallet = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    const txSig =
      "2jLLrsecu7ysY2w5t2qbTBstHuKUcbF1K34aPk7T13n4xJmntjHPUfRg8ZvFNH7WHFxCrXd1LBfPbHTT87dW1hKA";
    const detail = detailWithEvidence([
      {
        positionId: "pos-public-1",
        poolAddress: "ANCx141SujgVdbKz9NTEH8F38qWsnyyXsVju64aU3qLB",
        closedAtMs: T0,
        realizedPnlUsd: -2.5,
        closeReason: `wallet ${wallet} tx ${txSig} via https://rpc.internal.example.com/key?${["api", "key"].join("-")}=${["abcdef", "12345678"].join("")}`,
      },
    ]);
    const payload = buildEpochRegressionIssuePayload(detail);
    const serialized = `${payload.title}\n${payload.body}`;
    expect(serialized).not.toContain(wallet);
    expect(serialized).not.toContain(txSig);
    expect(serialized).not.toContain("rpc.internal.example.com");
    expect(serialized).not.toContain("api-key");
    expect(serialized).not.toContain(["abcdef", "12345678"].join(""));
    expect(serialized).toContain("ANCx141SujgVdbKz9NTEH8F38qWsnyyXsVju64aU3qLB");
    expect(serialized).toContain("prism-epoch-regression:deploy:e2");
  });
});

describe("epoch regression lifecycle", () => {
  it("reads only the bounded lookback window when the DB exposes a SQL since-reader", async () => {
    const calls: number[] = [];
    const metadata: Array<[string, string]> = [
      ["deploy_epoch:e1", marker("e1", T0)],
      ["deploy_epoch:e2", marker("e2", T0 + 10 * H)],
    ];
    const store = new Map(metadata);
    const positions = [...wins(5, T0 + H), ...losses(5, T0 + 11 * H)];
    const db = {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...store.entries()].filter(([key]) => key.startsWith(prefix)))),
      getClosedPositions: () => Effect.succeed(positions),
      getClosedPositionsSince: (sinceMs: number) => {
        calls.push(sinceMs);
        return Effect.succeed(
          positions.filter((p) => p.closedAt !== null && p.closedAt >= sinceMs),
        );
      },
      getMetadata: (key: string) => Effect.succeed(store.get(key) ?? null),
      setMetadata: (key: string, value: string) =>
        Effect.sync(() => {
          store.set(key, value);
        }),
      deleteMetadata: (key: string) =>
        Effect.sync(() => {
          store.delete(key);
        }),
      getPositionEventsByPosition: () => Effect.succeed([]),
    };
    const status = await runStatus(db);
    expect(status.tripped).toBe(true);
    expect(calls).toEqual([T0]);
  });

  it("prunes only its own alert metadata prefix beyond 200 keys", async () => {
    const metadata: Array<[string, string]> = [];
    for (let index = 0; index < 205; index += 1) {
      metadata.push([
        `epoch_regression_alert:deploy:e${index}`,
        JSON.stringify({ epochType: "deploy", epoch: `e${index}`, createdAtMs: T0 + index }),
      ]);
    }
    metadata.push(["deploy_epoch:keep", marker("keep", T0)]);
    const { db, store } = fakeDb({ positions: [], metadata });
    const r = recorders();
    await Effect.runPromise(watchCurrentEpochRegression({ db, memory: r.memory, alert: r.alert }));
    const remaining = [...store.keys()].filter((key) => key.startsWith("epoch_regression_alert:"));
    expect(remaining).toHaveLength(200);
    expect(store.has("deploy_epoch:keep")).toBe(true);
    expect(store.has("epoch_regression_alert:deploy:e0")).toBe(false);
    expect(store.has("epoch_regression_alert:deploy:e204")).toBe(true);
  });
});
