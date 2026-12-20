import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { generateKeyPairSync } from "node:crypto";
import {
  COPY_SIGNAL_V2_SCHEMA_VERSION,
  CopySignalReplayGuard,
  signCopySignalV2,
  type CopySignalV2Envelope,
  type CopySignalV2Payload,
} from "../engine/copy-signal-v2.js";
import {
  route,
  type FeedOptions,
  type FeedState,
  type HealthVerdict,
} from "../engine/copy-signal-feed.js";

const BASE_NOW = 1_800_000_000_000;
const RETENTION_MS = 600_000;
const STALE_MS = 30_000;
const SKEW_MS = 60_000;
const MAX_ENTRIES = 3;
const FEED_ID = "tear-v2-feed";
const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const POOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM";

const keys = generateKeyPairSync("ed25519");
const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();

type PublishWhen = "now" | "futureSkew" | "beyondSkew" | "past";

type Act =
  | { op: "advance"; byMs: number }
  | { op: "publish"; when: PublishWhen }
  | { op: "health" }
  | { op: "list" };

type Reply = { op: Act["op"] };

interface LastPublish {
  readonly when: PublishWhen;
  readonly status: number;
}

interface FeedApp {
  readonly state: FeedState;
  readonly options: FeedOptions;
  now: number;
  nextSeq: number;
  lastPublish: LastPublish | null;
  lastHealth: HealthVerdict | null;
  maintained: boolean;
}

interface Snap {
  readonly now: number;
  readonly envelopes: readonly {
    readonly seq: number;
    readonly observedAt: number;
    readonly expiresAt: number;
  }[];
  readonly lastPublish: LastPublish | null;
  readonly lastHealth: HealthVerdict | null;
  readonly maintained: boolean;
}

function signEnvelope(seq: number, observedAt: number, expiresAt: number): CopySignalV2Envelope {
  const payload: CopySignalV2Payload = {
    schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
    feedId: FEED_ID,
    seq,
    creatorHandle: "@tear",
    creatorWallet: WALLET,
    poolAddress: POOL,
    action: "ENTER",
    confidence: 0.8,
    observedAt,
    expiresAt,
  };
  return signCopySignalV2(payload, keys.privateKey);
}

function offsetFor(when: PublishWhen): number {
  switch (when) {
    case "now":
      return 0;
    case "futureSkew":
      return SKEW_MS;
    case "beyondSkew":
      return SKEW_MS + 1_000;
    case "past":
      return -120_000;
  }
}

const feedHost = host<FeedApp, Act, Reply, Snap>({
  open: () => {
    const state: FeedState = { observations: [] };
    const app: FeedApp = {
      state,
      options: {
        token: "tear-token",
        retentionMs: RETENTION_MS,
        maxEntries: MAX_ENTRIES,
        staleMs: STALE_MS,
        now: () => app.now,
        v2: {
          trustedCreatorPubkeyPem: publicKeyPem,
          replayGuard: new CopySignalReplayGuard(),
          maxFutureSkewMs: SKEW_MS,
          expectedFeedId: FEED_ID,
        },
      },
      now: BASE_NOW,
      nextSeq: 1,
      lastPublish: null,
      lastHealth: null,
      maintained: false,
    };
    return app;
  },
  act: (app, action) => {
    app.maintained = false;
    if (action.op === "advance") {
      app.now += action.byMs;
      app.lastPublish = null;
      app.lastHealth = null;
      return { op: "advance" };
    }
    if (action.op === "publish") {
      const observedAt = app.now + offsetFor(action.when);
      const envelope = signEnvelope(app.nextSeq, observedAt, observedAt + 120_000);
      app.nextSeq += 1;
      const reply = route(app.state, app.options, {
        method: "POST",
        path: "/signals",
        body: JSON.stringify(envelope),
      });
      app.lastPublish = { when: action.when, status: reply.status };
      app.lastHealth = null;
      app.maintained = reply.status === 202;
      return { op: "publish" };
    }
    if (action.op === "health") {
      const reply = route(app.state, app.options, {
        method: "GET",
        path: "/health",
        body: "",
      });
      // SAFETY: /health always returns its HealthVerdict body.
      app.lastHealth = reply.body as HealthVerdict;
      app.lastPublish = null;
      app.maintained = true;
      return { op: "health" };
    }
    route(app.state, app.options, { method: "GET", path: "/signals", body: "" });
    app.lastPublish = null;
    app.lastHealth = null;
    app.maintained = true;
    return { op: "list" };
  },
  observe: (app) => ({
    now: app.now,
    envelopes: (app.state.v2Envelopes ?? []).map((envelope) => ({
      seq: envelope.seq,
      observedAt: envelope.observedAt,
      expiresAt: envelope.expiresAt,
    })),
    lastPublish: app.lastPublish,
    lastHealth: app.lastHealth,
    maintained: app.maintained,
  }),
});

export default test<Act, undefined, { feed: typeof feedHost }>({
  id: "copy-signal-feed-v2-future-skew-retention-health",
  description:
    "future-skewed v2 envelopes within maxFutureSkewMs stay retained while health ages are clamped non-negative and out-of-skew POSTs are rejected",
  maxSteps: 8,
  hosts: { feed: feedHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "publish", when: "futureSkew" }, 4),
      choice<Act>({ op: "publish", when: "now" }, 2),
      choice<Act>({ op: "publish", when: "past" }, 2),
      choice<Act>({ op: "publish", when: "beyondSkew" }, 2),
      choice<Act>({ op: "advance", byMs: 20_000 }, 2),
      choice<Act>({ op: "advance", byMs: 100_000 }, 2),
      choice<Act>({ op: "advance", byMs: 700_000 }, 2),
      choice<Act>({ op: "health" }, 3),
      choice<Act>({ op: "list" }, 1),
    ];
  },
  act(w, action) {
    w.hosts.feed.send(action);
  },
  check(w) {
    const { now, envelopes, lastPublish, lastHealth, maintained } = w.snapshots.feed;
    assert(
      envelopes.length <= MAX_ENTRIES,
      "v2-retention-within-max-entries",
      `count=${envelopes.length}`,
    );
    if (maintained) {
      for (const envelope of envelopes) {
        assert(
          envelope.observedAt - now <= SKEW_MS,
          "retained-v2-within-future-skew",
          `seq=${envelope.seq} observedAt=${envelope.observedAt} now=${now} skew=${SKEW_MS}`,
        );
        assert(
          now - envelope.observedAt <= RETENTION_MS,
          "retained-v2-within-retention",
          `seq=${envelope.seq} observedAt=${envelope.observedAt} now=${now}`,
        );
        assert(
          now <= envelope.expiresAt,
          "retained-v2-not-expired",
          `seq=${envelope.seq} expiresAt=${envelope.expiresAt} now=${now}`,
        );
      }
    }
    if (lastPublish !== null && lastPublish.when === "beyondSkew") {
      assert(
        lastPublish.status === 400,
        "beyond-skew-post-rejected",
        `status=${lastPublish.status}`,
      );
    }
    if (lastHealth !== null) {
      const newest =
        envelopes.length === 0
          ? null
          : envelopes.reduce((max, envelope) => Math.max(max, envelope.observedAt), 0);
      const expectedAge = newest === null ? null : Math.max(0, now - newest);
      assert(
        lastHealth.ageMs === expectedAge,
        "v2-health-age-matches-clamped-newest",
        `healthAge=${String(lastHealth.ageMs)} expected=${String(expectedAge)} now=${now} newest=${String(newest)}`,
      );
      if (lastHealth.ageMs !== null) {
        assert(lastHealth.ageMs >= 0, "v2-health-age-not-negative", `ageMs=${lastHealth.ageMs}`);
        assert(
          lastHealth.ok === lastHealth.ageMs <= STALE_MS,
          "v2-health-ok-matches-age",
          `ok=${String(lastHealth.ok)} ageMs=${lastHealth.ageMs} staleMs=${STALE_MS}`,
        );
      } else {
        assert(
          lastHealth.ok === false,
          "empty-v2-feed-health-not-ok",
          `ok=${String(lastHealth.ok)}`,
        );
      }
    }
  },
});
