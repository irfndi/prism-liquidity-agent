import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { AppConfig } from "../config/types.js";
import type { AgentPolicySnapshot, PrismStateSnapshot } from "../types.js";

// ─── Config Service ─────────────────────────────────────────────────────────

export class ConfigService extends Context.Service<ConfigService, AppConfig>()("ConfigService") {}

// ─── Feedback Service ───────────────────────────────────────────────────────

export type FeedbackCategory = "friction" | "suggestion" | "observation" | "praise";
export type FeedbackSeverity = "low" | "medium" | "high";

export interface FeedbackContext {
  readonly prismVersion: string;
  readonly installMethod: string;
  readonly platform: string;
  readonly runtime: string;
  readonly nodeVersion?: string;
}

export interface AgentFeedback {
  readonly category: FeedbackCategory;
  readonly severity: FeedbackSeverity;
  readonly summary: string;
  readonly details?: string;
  readonly context?: FeedbackContext;
  readonly relatedFiles?: ReadonlyArray<string>;
}

export type FeedbackResult =
  | { kind: "rate_limited"; reason: string }
  | { kind: "opt_out" }
  | { kind: "local_only"; localId: string }
  | { kind: "cloud"; id: string; duplicate?: boolean }
  | { kind: "error"; error: string };

export interface FeedbackEntry {
  readonly id: string;
  readonly agentId: string;
  readonly category: FeedbackCategory;
  readonly severity: FeedbackSeverity;
  readonly summary: string;
  readonly details: string | null;
  readonly relatedFiles: ReadonlyArray<string>;
  readonly contextJson: string;
  readonly githubIssueNumber: number | null;
  readonly githubIssueUrl: string | null;
  readonly reportedAt: number;
  readonly hash: string;
}

export interface FeedbackApi {
  readonly submit: (feedback: AgentFeedback) => Effect.Effect<FeedbackResult, Error>;
  readonly list: () => Effect.Effect<ReadonlyArray<FeedbackEntry>, Error>;
  readonly listForAgent: (agentId: string) => Effect.Effect<ReadonlyArray<FeedbackEntry>, Error>;
  readonly getByHash: (hash: string) => Effect.Effect<FeedbackEntry | null, Error>;
  readonly setOptOut: (optOut: boolean) => Effect.Effect<void, Error>;
  readonly getOptOut: () => Effect.Effect<boolean, Error>;
}

export class FeedbackService extends Context.Service<FeedbackService, FeedbackApi>()(
  "FeedbackService",
) {}

// ─── Revenue Config Service ─────────────────────────────────────────────────

export interface RevenueConfig {
  readonly tier: string;
  readonly platformFeeRate: number;
  readonly revenueShareEnabled: boolean;
  readonly revenueShareOperatorPct: number;
  readonly feeWalletAddress: string;
}

export interface RevenueConfigApi {
  readonly getConfig: () => Effect.Effect<RevenueConfig, never>;
  readonly refreshConfig: () => Effect.Effect<RevenueConfig, never>;
}

export class RevenueConfigService extends Context.Service<RevenueConfigService, RevenueConfigApi>()(
  "RevenueConfigService",
) {}

// ─── Agent State Service (live snapshot for the read-only HTTP API) ────────

export interface AgentStateApi {
  readonly getSnapshot: () => Effect.Effect<PrismStateSnapshot, never>;
  readonly updateSnapshot: (patch: Partial<PrismStateSnapshot>) => Effect.Effect<void, never>;
  readonly setAgentPolicy: (patch: Partial<AgentPolicySnapshot>) => Effect.Effect<void, never>;
}

export class AgentStateService extends Context.Service<AgentStateService, AgentStateApi>()(
  "AgentStateService",
) {}

// ─── HTTP Status Server Service ──────────────────────────────────────────────

export interface HttpStatusServerApi {
  readonly start: () => Effect.Effect<void, Error>;
  readonly stop: () => Effect.Effect<void, Error>;
}

export class HttpStatusServerService extends Context.Service<
  HttpStatusServerService,
  HttpStatusServerApi
>()("HttpStatusServerService") {}
