import type {
  EnvelopeFieldContract,
  HarnessEnvelopeContract,
} from "./contracts/harness-envelope.js";
import {
  BLOOD_ORCHESTRATOR_PRIMARY_LABELS,
  DECISION_ASSEMBLY_CATALOG,
  DECISION_PROVENANCE_CATALOG,
  TERMINAL_ACTION_CATALOG,
  type BloodDecisionAssembly,
  type BloodOrchestratorPrimaryLabel,
  type TerminalAction,
  type TerminalDecisionProvenance,
} from "./terminal-action-provenance.js";

/**
 * Frozen schema-version-1 contracts for the companion diagnostic surface.
 *
 * Kept beside (not inside) `harness-contracts.ts` so the shared contract module
 * stays under the file-size ratchet; `harness-contracts.ts` spreads these into
 * `HTTP_STATUS_ENDPOINTS` / `HTTP_ENVELOPE_CONTRACTS`.
 */

export const COMPANION_V1_ENDPOINTS = [
  "/v1/capabilities",
  "/v1/openapi.json",
  "/v1/summary",
  "/v1/positions",
  "/v1/scan/latest",
  "/v1/decisions",
  "/v1/proposals",
  "/v1/settlements",
  "/v1/config",
  "/v1/bug-bundle",
] as const;

/** New endpoints added by this slice; the three earlier `/v1/*` routes keep
 *  their contracts in `harness-contracts.ts` (byte compatibility). */
export const COMPANION_V1_NEW_ENDPOINTS = [
  "/v1/capabilities",
  "/v1/openapi.json",
  "/v1/decisions",
  "/v1/proposals",
  "/v1/settlements",
  "/v1/config",
  "/v1/bug-bundle",
] as const;

type CompanionV1Endpoint = (typeof COMPANION_V1_NEW_ENDPOINTS)[number];
type FieldOptions = Omit<EnvelopeFieldContract, "type">;

function field(
  type: EnvelopeFieldContract["type"],
  options: FieldOptions = {},
): EnvelopeFieldContract {
  return { type, ...options };
}

const str = (options: FieldOptions = {}): EnvelopeFieldContract => field("string", options);
const num = (options: FieldOptions = {}): EnvelopeFieldContract => field("number", options);
const bool = (options: FieldOptions = {}): EnvelopeFieldContract => field("boolean", options);
const arr = (options: FieldOptions = {}): EnvelopeFieldContract => field("array", options);
const obj = (
  fields: Readonly<Record<string, EnvelopeFieldContract>>,
  options: FieldOptions = {},
): EnvelopeFieldContract => field("object", { ...options, fields });
const recordOf = (value: EnvelopeFieldContract): EnvelopeFieldContract =>
  field("object", { additionalProperties: value });
const nullable = (contract: EnvelopeFieldContract): EnvelopeFieldContract => ({
  ...contract,
  nullable: true,
});
const optional = (contract: EnvelopeFieldContract): EnvelopeFieldContract => ({
  ...contract,
  optional: true,
});

const primaryLabelCounters = obj({
  decisions: num({ minimum: 0, integer: true }),
  mismatches: num({ minimum: 0, integer: true }),
  fallbacks: num({ minimum: 0, integer: true }),
});

/**
 * Build one field per catalog key. The catalog IS the key union, so the cast
 * only restates the loop's invariant for TypeScript.
 */
function catalogFields<T extends string>(
  catalog: readonly T[],
  build: () => EnvelopeFieldContract,
): Record<T, EnvelopeFieldContract> {
  // SAFETY: every catalog key is written exactly once; no other keys exist.
  return Object.fromEntries(catalog.map((key) => [key, build()])) as Record<
    T,
    EnvelopeFieldContract
  >;
}

const safetyPauseFields = {
  active: bool(),
  reason: str(),
  triggeredAt: str(),
  resolvedAt: nullable(str()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const decisionFields = {
  timestamp: str(),
  cycleId: str(),
  action: str(),
  pool: str(),
  poolAddress: str(),
  confidence: num(),
  reasoning: str(),
  executed: bool(),
  paperTrading: bool(),
  positionId: nullable(str()),
  error: nullable(str()),
  ruleIds: arr(),
  gateTag: nullable(str()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const proposalFields = {
  proposalId: str(),
  poolAddress: str(),
  action: str(),
  confidence: num(),
  source: str(),
  sourceAgent: nullable(str()),
  status: str(),
  proposedAt: str(),
  expiresAt: str(),
  expired: bool(),
  positionSizeUsd: nullable(num()),
  reasoning: str(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const settlementStatusFields = {
  pending: num({ minimum: 0, integer: true }),
  prepared: num({ minimum: 0, integer: true }),
  submitted: num({ minimum: 0, integer: true }),
  confirmed: num({ minimum: 0, integer: true }),
  retryable: num({ minimum: 0, integer: true }),
  terminal: num({ minimum: 0, integer: true }),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const settlementSummaryFields = {
  pendingCount: num({ minimum: 0, integer: true }),
  pendingNotionalUsd: nullable(num()),
  pendingUnpricedCount: num({ minimum: 0, integer: true }),
  totalCount: num({ minimum: 0, integer: true }),
  readFailed: bool(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const settlementJobFields = {
  id: str(),
  positionId: nullable(str()),
  attributionKey: nullable(str()),
  status: str(),
  attempts: num({ minimum: 0, integer: true }),
  nextRetryAt: nullable(str()),
  expiresAt: str(),
  createdAt: str(),
  error: nullable(str()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const runtimeFields = {
  paperTrading: bool(),
  proposalMode: str(),
  marketScanEnabled: bool(),
  launchScanEnabled: bool(),
  hotWindowEnabled: bool(),
  fallenAngelEnabled: bool(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const COMPANION_CONFIG_FORBIDDEN_FIELDS = [
  "walletPrivateKey",
  "WALLET_PRIVATE_KEY",
  "heliusApiKey",
  "HELIUS_API_KEY",
  "solanaRpcUrl",
  "SOLANA_RPC_URL",
  "telegramBotToken",
  "TELEGRAM_BOT_TOKEN",
  "anthropicApiKey",
  "ANTHROPIC_API_KEY",
  "openaiApiKey",
  "OPENAI_API_KEY",
] as const;

const provenanceCountsContract = (): EnvelopeFieldContract =>
  obj(
    catalogFields<TerminalDecisionProvenance>(DECISION_PROVENANCE_CATALOG, () =>
      num({ minimum: 0, integer: true }),
    ),
  );

const terminalActionsContract = (): EnvelopeFieldContract =>
  obj({
    generatedAt: num({ minimum: 0, integer: true }),
    total: num({ minimum: 0, integer: true }),
    byAction: obj(
      catalogFields<TerminalAction>(TERMINAL_ACTION_CATALOG, () => provenanceCountsContract()),
    ),
    byAssembly: obj(
      catalogFields<BloodDecisionAssembly>(DECISION_ASSEMBLY_CATALOG, () =>
        provenanceCountsContract(),
      ),
    ),
  });

export const COMPANION_V1_ENVELOPE_CONTRACTS: Readonly<
  Record<CompanionV1Endpoint, HarnessEnvelopeContract>
> = {
  "/v1/capabilities": {
    name: "GET /v1/capabilities",
    schemaVersion: 1,
    fields: {
      schemaVersion: num({ literal: 1 }),
      readOnly: bool({ literal: true }),
      version: str(),
      paperTrading: bool(),
      proposalMode: str(),
      safetyPauseActive: nullable(bool()),
      safetyPauseReadFailed: bool(),
      lanes: obj({
        normal: bool(),
        marketScan: bool(),
        launch: bool(),
        hotWindow: bool(),
        fallenAngel: bool(),
      }),
      sse: obj({
        maxClients: num({ minimum: 0, integer: true }),
        activeClients: num({ minimum: 0, integer: true }),
      }),
      bloodKernel: obj({
        workerEnabled: bool(),
        shadowEnabled: bool(),
        calls: num({ minimum: 0, integer: true }),
        mismatches: num({ minimum: 0, integer: true }),
        fallbacks: num({ minimum: 0, integer: true }),
        restarts: num({ minimum: 0, integer: true }),
        lastMismatchFamily: nullable(str()),
        lastMismatchAt: nullable(str()),
        p95LatencyMs: num({ minimum: 0 }),
        latencySamples: num({ minimum: 0, integer: true }),
        loggedMismatches: num({ minimum: 0, integer: true }),
        suppressedMismatches: num({ minimum: 0, integer: true }),
        supervisorEnabled: bool(),
        correlationId: nullable(str()),
        circuitOpen: bool(),
        rejectedPending: num({ minimum: 0, integer: true }),
        sidecarRssKb: nullable(num({ minimum: 0, integer: true })),
        families: recordOf(
          obj({
            calls: num({ minimum: 0, integer: true }),
            mismatches: num({ minimum: 0, integer: true }),
            fallbacks: num({ minimum: 0, integer: true }),
            domainRejections: num({ minimum: 0, integer: true }),
            lastMismatchAt: nullable(str()),
            p95LatencyMs: num({ minimum: 0 }),
          }),
        ),
      }),
      bloodOrchestrator: obj({
        enabled: bool(),
        mode: str({ enum: ["off", "shadow", "primary"] }),
        ticks: num({ minimum: 0, integer: true }),
        mismatches: num({ minimum: 0, integer: true }),
        aborts: num({ minimum: 0, integer: true }),
        p95TickMs: num({ minimum: 0 }),
        sidecarRssKb: nullable(num({ minimum: 0, integer: true })),
        circuitOpen: bool(),
        restarts: num({ minimum: 0, integer: true }),
        rejectedPending: num({ minimum: 0, integer: true }),
        oracleUnavailable: num({ minimum: 0, integer: true }),
        primaryDecisions: num({ minimum: 0, integer: true }),
        fallbacks: num({ minimum: 0, integer: true }),
        primaryByLabel: obj(
          catalogFields<BloodOrchestratorPrimaryLabel>(
            BLOOD_ORCHESTRATOR_PRIMARY_LABELS,
            () => primaryLabelCounters,
          ),
        ),
        // F11: optional so frozen v1 fixtures produced before W5 still pass
        // validateHarnessEnvelope (additive diagnostic field).
        terminalActions: optional(terminalActionsContract()),
      }),
      endpoints: arr({ items: str() }),
    },
  },
  "/v1/openapi.json": {
    name: "GET /v1/openapi.json",
    fields: {
      openapi: str({ literal: "3.1.0" }),
      info: obj({
        title: str(),
        version: str(),
        description: optional(str()),
      }),
      paths: obj({}),
      components: optional(obj({})),
      servers: optional(arr()),
      tags: optional(arr()),
    },
  },
  "/v1/decisions": {
    name: "GET /v1/decisions",
    schemaVersion: 1,
    fields: {
      schemaVersion: num({ literal: 1 }),
      timestamp: str(),
      count: num({ minimum: 0, integer: true }),
      filters: obj({
        limit: num({ minimum: 1, maximum: 200, integer: true }),
        pool: nullable(str()),
        action: nullable(str()),
      }),
      decisions: arr({ items: obj(decisionFields) }),
    },
  },
  "/v1/proposals": {
    name: "GET /v1/proposals",
    schemaVersion: 1,
    fields: {
      schemaVersion: num({ literal: 1 }),
      timestamp: str(),
      mode: str(),
      count: num({ minimum: 0, integer: true }),
      proposals: arr({ items: obj(proposalFields) }),
    },
  },
  "/v1/settlements": {
    name: "GET /v1/settlements",
    schemaVersion: 1,
    fields: {
      schemaVersion: num({ literal: 1 }),
      timestamp: str(),
      summary: obj(settlementSummaryFields),
      countsByStatus: obj(settlementStatusFields),
      jobs: arr({ items: obj(settlementJobFields) }),
    },
  },
  "/v1/config": {
    name: "GET /v1/config",
    schemaVersion: 1,
    forbidFields: COMPANION_CONFIG_FORBIDDEN_FIELDS,
    fields: {
      schemaVersion: num({ literal: 1 }),
      redacted: bool({ literal: true }),
      timestamp: str(),
      config: obj({}),
      runtime: obj(runtimeFields),
    },
  },
  "/v1/bug-bundle": {
    name: "GET /v1/bug-bundle",
    schemaVersion: 1,
    forbidFields: COMPANION_CONFIG_FORBIDDEN_FIELDS,
    fields: {
      schemaVersion: num({ literal: 1 }),
      redacted: bool({ literal: true }),
      generatedAt: str(),
      version: str(),
      paperTrading: bool(),
      proposalMode: str(),
      safetyPause: nullable(obj(safetyPauseFields)),
      safetyPauseReadFailed: bool(),
      nonSecretConfig: obj({}),
      gateRejectionHistogram: arr({
        items: obj({
          tag: str(),
          count: num({ minimum: 0, integer: true }),
        }),
      }),
      recentDecisions: arr({ items: obj(decisionFields) }),
      settlementSummary: obj({
        countsByStatus: obj(settlementStatusFields),
        total: num({ minimum: 0, integer: true }),
        readFailed: bool(),
        pendingCount: num({ minimum: 0, integer: true }),
        pendingNotionalUsd: nullable(num()),
        pendingUnpricedCount: num({ minimum: 0, integer: true }),
      }),
      ledgerSummary: obj({
        openCount: num({ minimum: 0, integer: true }),
        closedCount: nullable(num({ minimum: 0, integer: true })),
        realizedPnlUsd: num(),
        positionsReadFailed: bool(),
      }),
    },
  },
};
