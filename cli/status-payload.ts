import * as Effect from "effect/Effect";
import type { CapitalEfficiency } from "../engine/capital-efficiency.js";
import type { AppConfig } from "../engine/config-service.js";
import { readHarnessReadModel, type HarnessReadModel } from "../engine/harness-read-model.js";
import type { DbApi } from "../engine/services.js";
import {
  SYSTEMONE_BREAKER_STATE_METADATA_KEY,
  parseSystemOneLocalSkips,
  persistedSystemOneBreakerOpen,
  systemOneLocalSkipsMetadataKey,
  systemOneLocalSkipsToday,
  systemOneProviderModelKey,
  systemOneUtcDay,
} from "../engine/systemone-gate.js";
import {
  buildSystemOneStatusSummary,
  type SystemOneStatusSummary,
} from "../engine/systemone-report.js";
import { resolveSystemOneTarget } from "../engine/systemone-service.js";

export type SystemOneStatusJson = SystemOneStatusSummary & {
  /** Persisted per-day local breaker/budget/limit refusals (never sent). */
  readonly localSkipsToday: number;
  readonly localSkipReasonsToday: Readonly<Record<string, number>>;
};

export type StatusJsonOutput = HarnessReadModel & {
  readonly capitalEfficiency: CapitalEfficiency;
  readonly systemOne: SystemOneStatusJson;
};

/** Merge persisted + in-memory local-skip counters (max per reason, never double-counted). */
function mergeSystemOneLocalSkips(
  persisted: NonNullable<ReturnType<typeof parseSystemOneLocalSkips>> | null,
  memory: ReturnType<typeof systemOneLocalSkipsToday>,
) {
  const reasons = { ...persisted?.byReason };
  for (const [reason, count] of Object.entries(memory.byReason)) {
    reasons[reason] = Math.max(reasons[reason] ?? 0, count);
  }
  return {
    localSkipsToday: Math.max(
      persisted?.total ?? 0,
      memory.total,
      Object.values(reasons).reduce((sum, count) => sum + count, 0),
    ),
    localSkipReasonsToday: reasons,
  };
}

export function parseStatusLimit(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? "20", 10);
  if (!Number.isFinite(parsed)) return 20;
  return Math.min(100, Math.max(1, parsed));
}

export interface BuildStatusPayloadInput {
  readonly db: DbApi;
  readonly config: AppConfig;
  readonly dbPath: string;
  readonly decisionLimit: number;
  readonly walletBalanceUsd?: number | null | undefined;
  readonly solPriceUsd?: number | null | undefined;
  readonly nowMs?: number | undefined;
}

/** Build the exact `prism status --json` payload from the DB + config (+ optional live reads). */
export function buildStatusPayload(
  input: BuildStatusPayloadInput,
): Effect.Effect<StatusJsonOutput, Error, never> {
  return Effect.gen(function* () {
    const { db, config, dbPath, decisionLimit } = input;
    const model = yield* readHarnessReadModel({
      db,
      config,
      dbPath,
      decisionLimit,
      walletBalanceUsd: input.walletBalanceUsd,
      solPriceUsd: input.solPriceUsd,
    });
    const systemOneTarget = resolveSystemOneTarget(config);
    const systemOneNowMs = input.nowMs ?? Date.now();
    const systemOneDayStart = Math.floor(systemOneNowMs / 86_400_000) * 86_400_000;
    const systemOneStats = db.getSystemOneDailyStats
      ? yield* db
          .getSystemOneDailyStats(systemOneDayStart, {
            provider: systemOneTarget.provider,
            model: systemOneTarget.model,
          })
          .pipe(Effect.catch(() => Effect.succeed({ calls: 0, estimatedSpendUsd: 0 })))
      : { calls: 0, estimatedSpendUsd: 0 };
    const breakerKey = `${SYSTEMONE_BREAKER_STATE_METADATA_KEY}:${systemOneTarget.provider}:${systemOneTarget.model}`;
    const persistedBreakerRaw =
      db.getMetadata != null
        ? yield* db.getMetadata(breakerKey).pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
    const systemOneProviderKey = systemOneProviderModelKey(
      systemOneTarget.provider,
      systemOneTarget.model,
    );
    const systemOneDay = systemOneUtcDay(systemOneNowMs);
    const persistedLocalSkipsRaw =
      db.getMetadata != null
        ? yield* db
            .getMetadata(systemOneLocalSkipsMetadataKey(systemOneProviderKey, systemOneDay))
            .pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
    const persistedLocalSkips = parseSystemOneLocalSkips(persistedLocalSkipsRaw);
    const memoryLocalSkips = systemOneLocalSkipsToday(systemOneProviderKey, systemOneNowMs);
    const { localSkipsToday, localSkipReasonsToday } = mergeSystemOneLocalSkips(
      persistedLocalSkips,
      memoryLocalSkips,
    );
    const systemOne: SystemOneStatusJson = {
      ...buildSystemOneStatusSummary({
        enabled: config.systemOneEnabled === true,
        provider: systemOneTarget.provider,
        model: systemOneTarget.model,
        callsToday: systemOneStats.calls,
        estimatedSpendUsd: systemOneStats.estimatedSpendUsd,
        breakerOpen: persistedSystemOneBreakerOpen(persistedBreakerRaw, systemOneNowMs),
      }),
      localSkipsToday,
      localSkipReasonsToday,
    };
    return { ...model, systemOne };
  });
}
