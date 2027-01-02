/**
 * Pure OpenAPI 3.1.0 document for the loopback companion API.
 *
 * The document is generated from static metadata only: no config values,
 * wallet addresses, RPC URLs or credentials ever enter it. External bots use
 * `GET /v1/openapi.json` to discover routes, parameters and schema-version-1
 * envelope shapes without reading source code.
 */
import type { JsonValue } from "./types.js";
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

const SCHEMA_PREFIX = "#/components/schemas/";

function ref(name: string) {
  return { $ref: `${SCHEMA_PREFIX}${name}` };
}

function jsonContent(schema: JsonValue) {
  return { "application/json": { schema } };
}

function jsonResponse(description: string, schema: JsonValue) {
  return { description, content: jsonContent(schema) };
}

function errorResponse(description: string) {
  return jsonResponse(description, ref("ErrorEnvelope"));
}

function queryParameter(name: string, description: string, schema: JsonValue) {
  return { name, in: "query", required: false, description, schema };
}

function getOperation(
  operationId: string,
  summary: string,
  responses: Readonly<Record<string, JsonValue>>,
  parameters?: ReadonlyArray<JsonValue>,
) {
  const base = { operationId, summary, responses };
  return parameters === undefined ? base : { ...base, parameters };
}

const nullableString = { type: ["string", "null"] };
const nullableNumber = { type: ["number", "null"] };

const primaryLabelCountersSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decisions", "mismatches", "fallbacks"],
  properties: {
    decisions: { type: "integer", minimum: 0 },
    mismatches: { type: "integer", minimum: 0 },
    fallbacks: { type: "integer", minimum: 0 },
  },
};

const errorEnvelopeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "code", "error", "message"],
  properties: {
    ok: { type: "boolean", const: false },
    code: { type: "string" },
    error: { type: "string" },
    message: { type: "string" },
  },
};

const safetyPauseSchema = {
  type: "object",
  additionalProperties: false,
  required: ["active", "reason", "triggeredAt", "resolvedAt"],
  properties: {
    active: { type: "boolean" },
    reason: { type: "string" },
    triggeredAt: { type: "string", format: "date-time" },
    resolvedAt: { type: ["string", "null"], format: "date-time" },
  },
};

const decisionSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "timestamp",
    "cycleId",
    "action",
    "pool",
    "poolAddress",
    "confidence",
    "reasoning",
    "executed",
    "paperTrading",
    "positionId",
    "error",
    "ruleIds",
    "gateTag",
  ],
  properties: {
    timestamp: { type: "string", format: "date-time" },
    cycleId: { type: "string" },
    action: { type: "string", enum: ["ENTER", "EXIT", "HOLD", "REBALANCE"] },
    pool: { type: "string" },
    poolAddress: { type: "string" },
    confidence: { type: "number" },
    reasoning: { type: "string" },
    executed: { type: "boolean" },
    paperTrading: { type: "boolean" },
    positionId: nullableString,
    error: nullableString,
    ruleIds: { type: "array", items: { type: "string" } },
    gateTag: {
      type: ["string", "null"],
      description: "First bracketed gate tag in the reasoning, e.g. [exit-impact].",
    },
  },
};

const positionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    positionId: { type: "string" },
    poolAddress: { type: "string" },
    pair: { type: "string" },
    lane: { type: "string", enum: ["normal", "hot-window", "launch", "fallen-angel"] },
    inRange: { type: ["boolean", "null"] },
    oorSide: { type: ["string", "null"], enum: ["above", "below", null] },
    openedAt: nullableString,
    ageMinutes: nullableNumber,
    entryUsd: { type: "number" },
    currentUsd: { type: "number" },
    accruedFeesUsd: { type: "number" },
    unrealizedPnlUsd: { type: "number" },
    unrealizedPnlPct: { type: "number" },
    lowerBinId: nullableNumber,
    upperBinId: nullableNumber,
    activeBinId: nullableNumber,
  },
};

const proposalSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "proposalId",
    "poolAddress",
    "action",
    "confidence",
    "source",
    "sourceAgent",
    "status",
    "proposedAt",
    "expiresAt",
    "expired",
    "positionSizeUsd",
    "reasoning",
  ],
  properties: {
    proposalId: { type: "string" },
    poolAddress: { type: "string" },
    action: { type: "string", enum: ["ENTER", "EXIT", "HOLD", "REBALANCE"] },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    source: { type: "string", enum: ["cli", "mcp"] },
    sourceAgent: nullableString,
    status: { type: "string", enum: ["pending", "approved", "executing", "rejected"] },
    proposedAt: { type: "string", format: "date-time" },
    expiresAt: { type: "string", format: "date-time" },
    expired: { type: "boolean" },
    positionSizeUsd: nullableNumber,
    reasoning: { type: "string" },
  },
};

const settlementStatusCountsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["pending", "prepared", "submitted", "confirmed", "retryable", "terminal"],
  properties: {
    pending: { type: "integer", minimum: 0 },
    prepared: { type: "integer", minimum: 0 },
    submitted: { type: "integer", minimum: 0 },
    confirmed: { type: "integer", minimum: 0 },
    retryable: { type: "integer", minimum: 0 },
    terminal: { type: "integer", minimum: 0 },
  },
};

const settlementSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "pendingCount",
    "pendingNotionalUsd",
    "pendingUnpricedCount",
    "totalCount",
    "readFailed",
  ],
  properties: {
    pendingCount: { type: "integer", minimum: 0 },
    pendingNotionalUsd: nullableNumber,
    pendingUnpricedCount: { type: "integer", minimum: 0 },
    totalCount: { type: "integer", minimum: 0 },
    readFailed: { type: "boolean" },
  },
};

const settlementJobSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "positionId",
    "attributionKey",
    "status",
    "attempts",
    "nextRetryAt",
    "expiresAt",
    "createdAt",
    "error",
  ],
  properties: {
    id: { type: "string" },
    positionId: nullableString,
    attributionKey: nullableString,
    status: {
      type: "string",
      enum: ["pending", "prepared", "submitted", "confirmed", "retryable", "terminal"],
    },
    attempts: { type: "integer", minimum: 0 },
    nextRetryAt: { type: ["string", "null"], format: "date-time" },
    expiresAt: { type: "string", format: "date-time" },
    createdAt: { type: "string", format: "date-time" },
    error: nullableString,
  },
};

const runtimeSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "paperTrading",
    "proposalMode",
    "marketScanEnabled",
    "launchScanEnabled",
    "hotWindowEnabled",
    "fallenAngelEnabled",
  ],
  properties: {
    paperTrading: { type: "boolean" },
    proposalMode: { type: "string", enum: ["autonomous", "supervised"] },
    marketScanEnabled: { type: "boolean" },
    launchScanEnabled: { type: "boolean" },
    hotWindowEnabled: { type: "boolean" },
    fallenAngelEnabled: { type: "boolean" },
  },
};

/**
 * Build one schema per catalog key. The catalog IS the key union, so the cast
 * only restates the loop's invariant for TypeScript.
 */
function catalogSchemaRecord<T extends string>(
  catalog: readonly T[],
  build: () => JsonValue,
): Record<T, JsonValue> {
  // SAFETY: every catalog key is written exactly once; no other keys exist.
  return Object.fromEntries(catalog.map((key) => [key, build()])) as Record<T, JsonValue>;
}

const provenanceCountsSchema = {
  type: "object",
  additionalProperties: false,
  required: [...DECISION_PROVENANCE_CATALOG],
  properties: catalogSchemaRecord<TerminalDecisionProvenance>(DECISION_PROVENANCE_CATALOG, () => ({
    type: "integer",
    minimum: 0,
  })),
};

const terminalActionProvenanceSchema = {
  type: "object",
  additionalProperties: false,
  required: ["generatedAt", "total", "byAction", "byAssembly"],
  properties: {
    generatedAt: { type: "integer", minimum: 0 },
    total: { type: "integer", minimum: 0 },
    byAction: {
      type: "object",
      additionalProperties: false,
      required: [...TERMINAL_ACTION_CATALOG],
      properties: catalogSchemaRecord<TerminalAction>(
        TERMINAL_ACTION_CATALOG,
        () => provenanceCountsSchema,
      ),
    },
    byAssembly: {
      type: "object",
      additionalProperties: false,
      required: [...DECISION_ASSEMBLY_CATALOG],
      properties: catalogSchemaRecord<BloodDecisionAssembly>(
        DECISION_ASSEMBLY_CATALOG,
        () => provenanceCountsSchema,
      ),
    },
  },
};

const schemas = {
  ErrorEnvelope: errorEnvelopeSchema,
  SafetyPause: safetyPauseSchema,
  Decision: decisionSchema,
  Position: positionSchema,
  Proposal: proposalSchema,
  SettlementStatusCounts: settlementStatusCountsSchema,
  SettlementSummary: settlementSummarySchema,
  SettlementJob: settlementJobSchema,
  Capabilities: {
    type: "object",
    additionalProperties: false,
    required: [
      "schemaVersion",
      "readOnly",
      "version",
      "paperTrading",
      "proposalMode",
      "safetyPauseActive",
      "safetyPauseReadFailed",
      "lanes",
      "sse",
      "bloodKernel",
      "bloodOrchestrator",
      "endpoints",
    ],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      readOnly: { type: "boolean", const: true },
      version: { type: "string" },
      paperTrading: { type: "boolean" },
      proposalMode: { type: "string", enum: ["autonomous", "supervised"] },
      safetyPauseActive: {
        type: ["boolean", "null"],
        description: "null when the safety-pause ledger could not be read (unknown, not false).",
      },
      safetyPauseReadFailed: { type: "boolean" },
      lanes: {
        type: "object",
        additionalProperties: false,
        required: ["normal", "marketScan", "launch", "hotWindow", "fallenAngel"],
        properties: {
          normal: { type: "boolean" },
          marketScan: { type: "boolean" },
          launch: { type: "boolean" },
          hotWindow: { type: "boolean" },
          fallenAngel: { type: "boolean" },
        },
      },
      sse: {
        type: "object",
        additionalProperties: false,
        required: ["maxClients", "activeClients"],
        properties: {
          maxClients: { type: "integer", minimum: 0 },
          activeClients: { type: "integer", minimum: 0 },
        },
      },
      bloodKernel: {
        type: "object",
        additionalProperties: false,
        required: [
          "workerEnabled",
          "shadowEnabled",
          "calls",
          "mismatches",
          "fallbacks",
          "restarts",
          "lastMismatchFamily",
          "lastMismatchAt",
          "p95LatencyMs",
          "latencySamples",
          "loggedMismatches",
          "suppressedMismatches",
          "supervisorEnabled",
          "correlationId",
          "circuitOpen",
          "rejectedPending",
          "sidecarRssKb",
          "families",
        ],
        properties: {
          workerEnabled: { type: "boolean" },
          shadowEnabled: { type: "boolean" },
          calls: { type: "integer", minimum: 0 },
          mismatches: { type: "integer", minimum: 0 },
          fallbacks: { type: "integer", minimum: 0 },
          restarts: { type: "integer", minimum: 0 },
          lastMismatchFamily: { type: ["string", "null"] },
          lastMismatchAt: { type: ["string", "null"] },
          p95LatencyMs: { type: "number", minimum: 0 },
          latencySamples: { type: "integer", minimum: 0 },
          loggedMismatches: { type: "integer", minimum: 0 },
          suppressedMismatches: { type: "integer", minimum: 0 },
          supervisorEnabled: { type: "boolean" },
          correlationId: { type: ["string", "null"] },
          circuitOpen: { type: "boolean" },
          rejectedPending: { type: "integer", minimum: 0 },
          sidecarRssKb: { type: ["integer", "null"], minimum: 0 },
          families: {
            type: "object",
            description:
              "Per-family soak counters keyed by native kernel family name; an absent family has not executed.",
            additionalProperties: {
              type: "object",
              additionalProperties: false,
              required: [
                "calls",
                "mismatches",
                "fallbacks",
                "domainRejections",
                "lastMismatchAt",
                "p95LatencyMs",
              ],
              properties: {
                calls: { type: "integer", minimum: 0 },
                mismatches: { type: "integer", minimum: 0 },
                fallbacks: { type: "integer", minimum: 0 },
                domainRejections: { type: "integer", minimum: 0 },
                lastMismatchAt: { type: ["string", "null"] },
                p95LatencyMs: { type: "number", minimum: 0 },
              },
            },
          },
        },
      },
      bloodOrchestrator: {
        type: "object",
        additionalProperties: false,
        required: [
          "enabled",
          "mode",
          "ticks",
          "mismatches",
          "aborts",
          "p95TickMs",
          "sidecarRssKb",
          "circuitOpen",
          "restarts",
          "rejectedPending",
          "oracleUnavailable",
          "primaryDecisions",
          "fallbacks",
          "primaryByLabel",
        ],
        properties: {
          enabled: { type: "boolean" },
          mode: { type: "string", enum: ["off", "shadow", "primary"] },
          ticks: { type: "integer", minimum: 0 },
          mismatches: { type: "integer", minimum: 0 },
          aborts: { type: "integer", minimum: 0 },
          p95TickMs: { type: "number", minimum: 0 },
          sidecarRssKb: { type: ["integer", "null"], minimum: 0 },
          circuitOpen: { type: "boolean" },
          restarts: { type: "integer", minimum: 0 },
          rejectedPending: { type: "integer", minimum: 0 },
          oracleUnavailable: { type: "integer", minimum: 0 },
          primaryDecisions: { type: "integer", minimum: 0 },
          fallbacks: { type: "integer", minimum: 0 },
          primaryByLabel: {
            type: "object",
            description:
              "Primary-mode per-label counters keyed by the eight S4a–S4h assembly labels plus the schedule resolver; every label is always present.",
            additionalProperties: false,
            required: [...BLOOD_ORCHESTRATOR_PRIMARY_LABELS],
            properties: catalogSchemaRecord<BloodOrchestratorPrimaryLabel>(
              BLOOD_ORCHESTRATOR_PRIMARY_LABELS,
              () => primaryLabelCountersSchema,
            ),
          },
          // F11 diagnostic (optional: pre-W5 frozen v1 payloads lack it).
          terminalActions: terminalActionProvenanceSchema,
        },
      },
      endpoints: { type: "array", items: { type: "string" } },
    },
  },
  Summary: {
    type: "object",
    additionalProperties: false,
    required: [
      "schemaVersion",
      "timestamp",
      "version",
      "paperTrading",
      "running",
      "healthy",
      "dbReadable",
      "positionsReadFailed",
      "safetyPause",
      "walletUsd",
      "deployedUsd",
      "equityUsd",
      "realizedPnlUsd",
      "realizedPnlSol",
      "openCount",
      "maxOpenPositions",
    ],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      timestamp: { type: "string", format: "date-time" },
      version: { type: "string" },
      paperTrading: { type: "boolean" },
      running: { type: "boolean" },
      healthy: { type: "boolean" },
      dbReadable: { type: "boolean" },
      positionsReadFailed: { type: "boolean" },
      safetyPause: { oneOf: [ref("SafetyPause"), { type: "null" }] },
      walletUsd: nullableNumber,
      deployedUsd: { type: "number" },
      equityUsd: { type: "number" },
      realizedPnlUsd: { type: "number" },
      realizedPnlSol: nullableNumber,
      openCount: { type: "integer", minimum: 0 },
      maxOpenPositions: { type: "integer", minimum: 0 },
      pnl: { type: "object", description: "Additive closed-performance block when ?include=pnl." },
    },
  },
  Positions: {
    type: "object",
    additionalProperties: false,
    required: [
      "schemaVersion",
      "timestamp",
      "dbReadable",
      "positionsReadFailed",
      "count",
      "totalValueUsd",
      "totalUnrealizedPnlUsd",
      "totalAccruedFeesUsd",
      "positions",
    ],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      timestamp: { type: "string", format: "date-time" },
      dbReadable: { type: "boolean" },
      positionsReadFailed: { type: "boolean" },
      count: { type: "integer", minimum: 0 },
      totalValueUsd: { type: "number" },
      totalUnrealizedPnlUsd: { type: "number" },
      totalAccruedFeesUsd: { type: "number" },
      positions: { type: "array", items: ref("Position") },
    },
  },
  ScanLatest: {
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "timestamp", "lastCycleAt", "slots", "pools"],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      timestamp: { type: "string", format: "date-time" },
      lastCycleAt: nullableString,
      slots: {
        type: "object",
        additionalProperties: false,
        required: ["open", "max", "byLane"],
        properties: {
          open: { type: "integer", minimum: 0 },
          max: { type: "integer", minimum: 0 },
          byLane: {
            type: "object",
            additionalProperties: false,
            required: ["normal", "hot-window", "launch", "fallen-angel"],
            properties: {
              normal: { type: "integer", minimum: 0 },
              "hot-window": { type: "integer", minimum: 0 },
              launch: { type: "integer", minimum: 0 },
              "fallen-angel": { type: "integer", minimum: 0 },
            },
          },
        },
      },
      pools: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            poolAddress: { type: "string" },
            action: { type: "string" },
            confidence: { type: "number" },
            executed: { type: "boolean" },
            cycleId: { type: "string" },
            timestamp: { type: "string", format: "date-time" },
            reasoning: { type: "string" },
            gates: { type: "array", items: { type: "string" } },
            ruleIds: { type: "array", items: { type: "string" } },
            error: nullableString,
          },
        },
      },
    },
  },
  Decisions: {
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "timestamp", "count", "filters", "decisions"],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      timestamp: { type: "string", format: "date-time" },
      count: { type: "integer", minimum: 0 },
      filters: {
        type: "object",
        additionalProperties: false,
        required: ["limit", "pool", "action"],
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 200 },
          pool: nullableString,
          action: nullableString,
        },
      },
      decisions: { type: "array", items: ref("Decision") },
    },
  },
  Proposals: {
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "timestamp", "mode", "count", "proposals"],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      timestamp: { type: "string", format: "date-time" },
      mode: { type: "string", enum: ["autonomous", "supervised"] },
      count: { type: "integer", minimum: 0 },
      proposals: { type: "array", items: ref("Proposal") },
    },
  },
  Settlements: {
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "timestamp", "summary", "countsByStatus", "jobs"],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      timestamp: { type: "string", format: "date-time" },
      summary: ref("SettlementSummary"),
      countsByStatus: ref("SettlementStatusCounts"),
      jobs: { type: "array", items: ref("SettlementJob") },
    },
  },
  ConfigSnapshot: {
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "redacted", "timestamp", "config", "runtime"],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      redacted: { type: "boolean", const: true },
      timestamp: { type: "string", format: "date-time" },
      config: {
        type: "object",
        description: "Known non-secret config keys with URL/credential shapes scrubbed.",
        additionalProperties: { type: "string" },
      },
      runtime: ref("Runtime"),
    },
  },
  Runtime: runtimeSchema,
  BugBundle: {
    type: "object",
    additionalProperties: false,
    required: [
      "schemaVersion",
      "redacted",
      "generatedAt",
      "version",
      "paperTrading",
      "proposalMode",
      "safetyPause",
      "safetyPauseReadFailed",
      "nonSecretConfig",
      "gateRejectionHistogram",
      "recentDecisions",
      "settlementSummary",
      "ledgerSummary",
    ],
    properties: {
      schemaVersion: { type: "integer", const: 1 },
      redacted: { type: "boolean", const: true },
      generatedAt: { type: "string", format: "date-time" },
      version: { type: "string" },
      paperTrading: { type: "boolean" },
      proposalMode: { type: "string", enum: ["autonomous", "supervised"] },
      safetyPause: { oneOf: [ref("SafetyPause"), { type: "null" }] },
      safetyPauseReadFailed: {
        type: "boolean",
        description: "true when the safety-pause ledger could not be read; safetyPause is null.",
      },
      nonSecretConfig: {
        type: "object",
        additionalProperties: { type: "string" },
      },
      gateRejectionHistogram: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["tag", "count"],
          properties: {
            tag: {
              type: "string",
              examples: ["[exit-impact]", "[whale-dump-impact]", "[lvr-gate]"],
            },
            count: { type: "integer", minimum: 0 },
          },
        },
      },
      recentDecisions: { type: "array", items: ref("Decision") },
      settlementSummary: {
        type: "object",
        additionalProperties: false,
        required: [
          "countsByStatus",
          "total",
          "readFailed",
          "pendingCount",
          "pendingNotionalUsd",
          "pendingUnpricedCount",
        ],
        properties: {
          countsByStatus: ref("SettlementStatusCounts"),
          total: { type: "integer", minimum: 0 },
          readFailed: { type: "boolean" },
          pendingCount: { type: "integer", minimum: 0 },
          pendingNotionalUsd: nullableNumber,
          pendingUnpricedCount: { type: "integer", minimum: 0 },
        },
      },
      ledgerSummary: {
        type: "object",
        additionalProperties: false,
        required: ["openCount", "closedCount", "realizedPnlUsd", "positionsReadFailed"],
        properties: {
          openCount: { type: "integer", minimum: 0 },
          closedCount: { type: ["integer", "null"], minimum: 0 },
          realizedPnlUsd: { type: "number" },
          positionsReadFailed: { type: "boolean" },
        },
      },
    },
  },
};

const decisionParameters: ReadonlyArray<JsonValue> = [
  queryParameter("limit", "Maximum decisions returned (default 50, capped at 200).", {
    type: "integer",
    minimum: 1,
    maximum: 200,
    default: 50,
  }),
  queryParameter("pool", "Exact pool address filter.", { type: "string" }),
  queryParameter("action", "Decision action filter.", {
    type: "string",
    enum: ["ENTER", "EXIT", "HOLD", "REBALANCE"],
  }),
];

const proposalParameters: ReadonlyArray<JsonValue> = [
  queryParameter("status", "Proposal status filter (default pending).", {
    type: "string",
    enum: ["pending", "approved", "all"],
    default: "pending",
  }),
  queryParameter("limit", "Maximum proposals returned (default 50, capped at 200).", {
    type: "integer",
    minimum: 1,
    maximum: 200,
    default: 50,
  }),
];

const paths = {
  "/v1/capabilities": {
    get: getOperation("getCapabilities", "Machine-readable companion capabilities", {
      "200": jsonResponse("Capability envelope", ref("Capabilities")),
      "503": errorResponse("Read model unavailable"),
    }),
  },
  "/v1/openapi.json": {
    get: getOperation("getOpenApiDocument", "This OpenAPI 3.1.0 document", {
      "200": jsonResponse("OpenAPI document", { type: "object" }),
    }),
  },
  "/v1/summary": {
    get: getOperation(
      "getSummary",
      "Compact health and portfolio summary",
      {
        "200": jsonResponse("Summary envelope", ref("Summary")),
        "503": errorResponse("Read model unavailable"),
      },
      [
        queryParameter("include", "Set to pnl to add closed-trade performance.", {
          type: "string",
          enum: ["pnl"],
        }),
      ],
    ),
  },
  "/v1/positions": {
    get: getOperation("getPositions", "Open position projection", {
      "200": jsonResponse("Positions envelope", ref("Positions")),
      "503": errorResponse("Read model unavailable"),
    }),
  },
  "/v1/scan/latest": {
    get: getOperation("getLatestScan", "Latest per-pool decision and gate summaries", {
      "200": jsonResponse("Scan envelope", ref("ScanLatest")),
      "503": errorResponse("Read model unavailable"),
    }),
  },
  "/v1/decisions": {
    get: getOperation(
      "getDecisions",
      "Recent audit decisions with extracted gate tags",
      {
        "200": jsonResponse("Decisions envelope", ref("Decisions")),
        "400": errorResponse("Invalid action filter"),
        "503": errorResponse("Read model unavailable"),
      },
      decisionParameters,
    ),
  },
  "/v1/proposals": {
    get: getOperation(
      "getProposals",
      "Recent proposals with harness attribution",
      {
        "200": jsonResponse("Proposals envelope", ref("Proposals")),
        "400": errorResponse("Invalid status filter"),
        "503": errorResponse("Database unavailable"),
      },
      proposalParameters,
    ),
  },
  "/v1/settlements": {
    get: getOperation(
      "getSettlements",
      "Settlement status counts and recent unresolved jobs",
      {
        "200": jsonResponse("Settlements envelope", ref("Settlements")),
        "503": errorResponse("Read model unavailable"),
      },
      [
        queryParameter("limit", "Maximum unsettled jobs returned (default 50, capped at 200).", {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
        }),
      ],
    ),
  },
  "/v1/config": {
    get: getOperation("getConfig", "Redacted non-secret config snapshot", {
      "200": jsonResponse("Config envelope", ref("ConfigSnapshot")),
    }),
  },
  "/v1/bug-bundle": {
    get: getOperation("getBugBundle", "One-call redacted diagnostic packet", {
      "200": jsonResponse("Bug bundle", ref("BugBundle")),
      "503": errorResponse("Read model unavailable"),
    }),
  },
  "/v1/events/stream": {
    get: getOperation(
      "streamCompanionEvents",
      "Server-sent events for position, safety-pause, scan and proposal edges",
      {
        "200": {
          description: "SSE stream (schemaVersion 1 events, heartbeat keepalives)",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        "503": errorResponse("SSE client capacity reached"),
      },
      [
        {
          name: "Last-Event-ID",
          in: "header",
          required: false,
          description: "Replay cursor from a previous stream.",
          schema: { type: "integer", minimum: 0 },
        },
      ],
    ),
  },
};

/** Build the self-contained OpenAPI 3.1.0 document for every `/v1/*` route. */
export function buildCompanionOpenApiDocument(input: { readonly version: string }) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Prism Companion API",
      version: input.version,
      description:
        "Read-only loopback API for companion bots and diagnostic harnesses. " +
        "Non-GET/HEAD requests answer 405; no write surface exists.",
    },
    servers: [
      {
        url: "http://127.0.0.1:{port}",
        description: "Loopback only (Host and Origin are DNS-rebinding guarded)",
        variables: { port: { default: "8787" } },
      },
    ],
    tags: [
      { name: "meta", description: "Capabilities and this document" },
      { name: "read", description: "Read-only ledger and scan projections" },
      { name: "diagnostics", description: "Redacted diagnostic packet" },
    ],
    paths,
    components: { schemas },
  };
}
