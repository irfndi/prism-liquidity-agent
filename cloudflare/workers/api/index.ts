import { Effect } from "effect";
import { Hono } from "hono";
import { timingSafeEqual } from "../shared/security";
import type { ApiHonoEnv, Env } from "./env";
import {
  authenticateUser,
  isAdminAuthorized,
  isBotAuthorized,
  rateLimitHit,
  type WaitUntilContext,
} from "./lib/core";
import {
  DEFAULT_EDGE_RATE_LIMIT_MAX,
  DEFAULT_EDGE_RATE_LIMIT_WINDOW_MS,
  FixedWindowRateLimiter,
  positiveIntFromEnv,
} from "./lib/edge-guard";
import { registerAlertRoutes } from "./routes/alerts";
import { registerAuthRoutes } from "./routes/auth";
import { registerDevicePageRoutes } from "./routes/device-page";
import { registerFeedbackRoutes } from "./routes/feedback";
import { registerHeartbeatRoutes, runHeartbeatWatchdog } from "./routes/heartbeat";
import { registerOpsRoutes } from "./routes/ops";
import { registerRelayRoutes } from "./routes/relay";
import { registerSiwsAuthRoutes } from "./routes/siws-auth";
import { registerTelemetryRoutes } from "./routes/telemetry";

export { AgentRelayDO } from "./relay/agent-relay-do";

export { timingSafeEqual };
export { rateLimitHit };
export { runHeartbeatWatchdog };
export type { Env };
export type { ApiHonoEnv } from "./env";

const app = new Hono<ApiHonoEnv>();
const edgeRateLimiter = new FixedWindowRateLimiter();

// Cheap in-isolate per-IP fixed window: sheds bot/retry storms with a fast 429
// before auth, body parsing, or any D1/KV access. Only external edge traffic
// carries CF-Connecting-IP; service-binding calls from the Telegram worker have
// no client IP and keep their own per-route limits instead of sharing one
// "unknown" bucket across every Telegram user.
app.use("*", async (c, next) => {
  const clientIp = c.req.header("CF-Connecting-IP");
  if (clientIp) {
    const limit = positiveIntFromEnv(c.env.EDGE_RATE_LIMIT_MAX, DEFAULT_EDGE_RATE_LIMIT_MAX);
    const windowMs = positiveIntFromEnv(
      c.env.EDGE_RATE_LIMIT_WINDOW_MS,
      DEFAULT_EDGE_RATE_LIMIT_WINDOW_MS,
    );
    const decision = edgeRateLimiter.hit(`edge:${clientIp}`, limit, windowMs);
    c.header("X-RateLimit-Limit", String(decision.limit));
    c.header("X-RateLimit-Remaining", String(decision.remaining));
    if (!decision.allowed) {
      c.header("Retry-After", String(decision.retryAfterSeconds));
      return c.json({ error: "Rate limit exceeded. Try again later." }, 429);
    }
  }
  await next();
});

// Retired billing/referral/custody routes (#896 Phase 0 / #892) are gone:
// answer 404 regardless of auth instead of reviving a legacy surface.
const REMOVED_ROUTES = [
  "/v1/referral",
  "/v1/referral/*",
  "/v1/revenue",
  "/v1/revenue/*",
  "/v1/fee-wallet",
  "/v1/subscription",
  "/v1/subscription/*",
  "/v1/config",
  "/v1/wallet",
] as const;
for (const path of REMOVED_ROUTES) {
  app.all(path, (c) => c.json({ error: "Not found" }, 404));
}

// Explicit authentication policy for /v1 routes. Anything not listed here
// falls through to the fail-closed API-key gate below, so a new route cannot
// accidentally skip authentication.
const PUBLIC_V1_ROUTES = new Set([
  "POST /v1/register",
  "POST /v1/link-telegram/confirm",
  "POST /v1/telemetry/fleet",
  "POST /v1/heartbeat",
  "GET /v1/stats/public",
]);
const OPTIONAL_AUTH_V1_ROUTES = new Set([
  "POST /v1/installs/ping",
  "POST /v1/errors/report",
  "POST /v1/errors/batch",
]);
const BOT_AUTH_V1_ROUTES = new Set([
  "POST /v1/whoami-telegram",
  "POST /v1/register-telegram",
  "POST /v1/agent-status",
  "POST /v1/alerts/preferences",
]);
const ADMIN_AUTH_V1_ROUTES = new Set([
  "GET /v1/feedback",
  "GET /v1/audit",
  "GET /v1/errors/stats",
]);

app.use("/v1/*", async (c, next) => {
  const authHeader = c.req.header("Authorization");
  const match = authHeader?.match(/^Bearer\s+(.+)$/);
  const token = match?.[1];
  if (token) {
    c.set("apiKey", token);
  }

  const routeKey = `${c.req.method.toUpperCase()} ${c.req.path}`;
  // Non-custodial SIWS/CAIP-122 + RFC 8628 device-flow auth routes enforce
  // their own public / SIWS-proof / session-bearer policy inside the route
  // module (the legacy API-key gate must never reject them). The relay route
  // verifies its own scoped session bearer (`relay:agent` / `relay:client`).
  if (c.req.path === "/v1/auth" || c.req.path.startsWith("/v1/auth/")) {
    await next();
    return;
  }
  if (c.req.path === "/v1/relay/connect") {
    await next();
    return;
  }
  if (PUBLIC_V1_ROUTES.has(routeKey)) {
    await next();
    return;
  }
  if (OPTIONAL_AUTH_V1_ROUTES.has(routeKey)) {
    if (token) {
      let ctx: WaitUntilContext | undefined;
      try {
        ctx = c.executionCtx;
      } catch {
        ctx = undefined;
      }
      const user = await Effect.runPromise(authenticateUser(c.env.DB, token, ctx));
      if (!user) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      c.set("optionalUser", user);
    }
    await next();
    return;
  }
  if (BOT_AUTH_V1_ROUTES.has(routeKey)) {
    if (!(await isBotAuthorized(c.env, c.req.header("X-Bot-Api-Secret")))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
    return;
  }
  if (ADMIN_AUTH_V1_ROUTES.has(routeKey)) {
    if (!(await isAdminAuthorized(c.env, token))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
    return;
  }

  // Default: require a valid API key.
  if (!token) {
    return c.json({ error: "API key required" }, 401);
  }
  let ctx: WaitUntilContext | undefined;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = undefined;
  }
  const user = await Effect.runPromise(authenticateUser(c.env.DB, token, ctx));
  if (!user) {
    return c.json(
      { error: routeKey === "POST /v1/login" ? "Invalid API key" : "Unauthorized" },
      401,
    );
  }
  c.set("user", user);
  await next();
});

registerDevicePageRoutes(app);
registerAuthRoutes(app);
registerSiwsAuthRoutes(app);
registerRelayRoutes(app);
registerAlertRoutes(app);
registerTelemetryRoutes(app);
registerFeedbackRoutes(app);
registerOpsRoutes(app);
registerHeartbeatRoutes(app);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  async scheduled(
    controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    try {
      await runHeartbeatWatchdog(env, {
        ...(typeof controller?.scheduledTime === "number"
          ? { nowMs: controller.scheduledTime }
          : {}),
      });
    } catch (cause) {
      console.error(
        JSON.stringify({
          message: "Heartbeat watchdog run failed",
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }
  },
} satisfies ExportedHandler<Env>;
