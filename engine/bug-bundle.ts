/**
 * Pure redacted diagnostic packet for external diagnostic bots.
 *
 * One `GET /v1/bug-bundle` call must answer gate, config and accounting
 * questions without reading `.env`, raw logs, the wallet key or RPC URLs.
 * Every entry point here is read-only and deterministic for the same input:
 * secrets are excluded by key classification, URLs are replaced wholesale,
 * credential-shaped strings are masked, and collections are bounded/sorted.
 */
import { KNOWN_CONFIG_KEYS, isEnvOnlyConfigKey, isSecretConfigKey } from "./config/fields.js";
import { redactConfigValue } from "./config-toml.js";
import type { HarnessReadModel } from "./harness-read-model.js";
import { redactSecrets } from "./logger.js";
import { redactRpcText } from "./rpc-url.js";
import type { SettlementJobStatus } from "./types.js";

const REDACTED = "[redacted]";
const MAX_DECISIONS = 25;
const MAX_REASONING_CHARS = 400;

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/gi;
const CREDENTIAL_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const SOLANA_SECRET_KEY_PATTERN = /\b[1-9A-HJ-NP-Za-km-z]{80,90}\b/g;
const PRIVATE_KEY_ARRAY_PATTERN = /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g;
const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g;

/**
 * `Authorization: Bearer …` / `Proxy-Authorization: Basic …` credentials are
 * masked by header shape regardless of payload length; the scheme stays so the
 * field remains readable while the credential never survives.
 */
const AUTHORIZATION_HEADER_PATTERN =
  /\b((?:proxy-)?authorization["']?\s*[:=]\s*["']?)((?:bearer|basic)\s+)[^\s"',;]+/gi;
/** Standalone `Bearer <token>` payloads are masked only when token-shaped. */
const STANDALONE_BEARER_PATTERN = /\b(Bearer\s+)([A-Za-z0-9\-._~+/]{20,}={0,2})/g;
/** Standalone `Basic <base64>` payloads are shape-checked to skip prose. */
const STANDALONE_BASIC_PATTERN = /\b(Basic\s+)([A-Za-z0-9+/]{12,}={0,2})/g;

/** Explicitly identified credential field names (JSON/quoted/key=value). */
const CREDENTIAL_FIELD_ALTERNATION = [
  "auth[_-]?token",
  "access[_-]?token",
  "refresh[_-]?token",
  "api[_-]?key",
  "x-api-key",
  "client[_-]?secret",
  "private[_-]?key",
  "password",
  "passwd",
  "secret",
  "token",
].join("|");
const DOUBLE_QUOTED_CREDENTIAL_PATTERN = new RegExp(
  `("(?:${CREDENTIAL_FIELD_ALTERNATION})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`,
  "gi",
);
const SINGLE_QUOTED_CREDENTIAL_PATTERN = new RegExp(
  `('(?:${CREDENTIAL_FIELD_ALTERNATION})'\\s*:\\s*)'(?:[^'\\\\]|\\\\.)*'`,
  "gi",
);
const BARE_CREDENTIAL_PATTERN = new RegExp(
  `\\b((?:${CREDENTIAL_FIELD_ALTERNATION})\\s*[=:]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;&)\\]}"']+)`,
  "gi",
);

const GATE_TAG_PATTERN = /\[([a-z][a-z0-9:_-]*)\]/gi;
const GATE_TAG_GRAMMAR = /^[a-z][a-z0-9:_-]{1,40}$/;
const CREDENTIAL_TAG_PREFIX_PATTERN = /^(?:sk-|gh[pousr]_|xox[baprs]-|akia[0-9a-z])/;

const KNOWN_CONFIG_KEY_SET = new Set<string>(KNOWN_CONFIG_KEYS);

/**
 * Scrub free text for a diagnostic response: private-key material, header and
 * key/value credentials, then configured secret values, URL credentials, every
 * URL wholesale, then credential-shaped tokens. Masking runs before any
 * truncation so a credential can never survive as a sliced prefix.
 */
export function scrubCompanionText(text: string, maxChars?: number): string {
  let out = text
    .replace(PEM_PRIVATE_KEY_PATTERN, REDACTED)
    .replace(PRIVATE_KEY_ARRAY_PATTERN, REDACTED)
    .replace(AUTHORIZATION_HEADER_PATTERN, `$1$2${REDACTED}`)
    .replace(DOUBLE_QUOTED_CREDENTIAL_PATTERN, `$1"${REDACTED}"`)
    .replace(SINGLE_QUOTED_CREDENTIAL_PATTERN, `$1'${REDACTED}'`)
    .replace(BARE_CREDENTIAL_PATTERN, `$1${REDACTED}`);
  out = maskStandaloneAuthorizationTokens(out);
  // Remove URLs wholesale before exact-secret substitution so a configured
  // RPC URL (and any credential it embeds) can never survive as `[REDACTED]`
  // host/path fragments that still disclose infrastructure.
  out = redactRpcText(out)
    .replace(URL_PATTERN, "[url]")
    .replace(CREDENTIAL_TOKEN_PATTERN, REDACTED);
  out = redactSecrets(out).replace(SOLANA_SECRET_KEY_PATTERN, REDACTED);
  if (maxChars === undefined || out.length <= maxChars) return out;
  return out.slice(0, maxChars);
}

function maskStandaloneAuthorizationTokens(text: string): string {
  return text
    .replace(STANDALONE_BEARER_PATTERN, `$1${REDACTED}`)
    .replace(STANDALONE_BASIC_PATTERN, (match: string, scheme: string, payload: string) =>
      isBasicCredentialPayload(payload) ? `${scheme}${REDACTED}` : match,
    );
}

/**
 * Base64 `user:password` payloads are mixed-case, carry digits, or end with
 * padding; a plain lowercase English word after `Basic` is prose, not a
 * credential, and must survive.
 */
function isBasicCredentialPayload(payload: string): boolean {
  if (/\d/.test(payload)) return true;
  if (payload.endsWith("=")) return true;
  const uppercase = payload.replace(/[^A-Z]/g, "").length;
  return uppercase >= 2;
}

/**
 * Structured `[gate-name]` tags embedded in an audit reasoning string.
 * The text is scrubbed FIRST so a credential inside brackets (e.g.
 * `[sk-…]`) can never become a gate tag or enter the rejection histogram.
 */
export function extractGateTags(reasoning: string, maxTags = Number.POSITIVE_INFINITY): string[] {
  const tags: string[] = [];
  for (const match of scrubCompanionText(reasoning).matchAll(GATE_TAG_PATTERN)) {
    const tag = match[1];
    if (tag === undefined) continue;
    const normalized = tag.toLowerCase();
    if (!isTrustworthyGateTag(normalized)) continue;
    const rendered = `[${normalized}]`;
    if (!tags.includes(rendered)) tags.push(rendered);
    if (tags.length >= maxTags) break;
  }
  return tags;
}

/** Structured `[gate-name]` tags embedded in an audit reasoning string. */
export function extractGateTag(reasoning: string): string | null {
  return extractGateTags(reasoning, 1)[0] ?? null;
}

function isTrustworthyGateTag(tag: string): boolean {
  if (!GATE_TAG_GRAMMAR.test(tag)) return false;
  if (tag.includes("redacted") || tag.includes("*")) return false;
  if (CREDENTIAL_TAG_PREFIX_PATTERN.test(tag)) return false;
  // An unseparated long run mixing letters and digits is a token, not a gate.
  return !(tag.length >= 20 && /^[a-z0-9]+$/.test(tag) && /\d/.test(tag));
}

/**
 * Non-secret active config snapshot from ordered key/value sources (highest
 * precedence first). Only known, non-secret, non-env-only keys survive; every
 * value is redacted as a config value and then scrubbed as diagnostic text.
 */
export function buildNonSecretConfigSnapshot(
  sources: ReadonlyArray<Readonly<Record<string, string | undefined>>>,
) {
  const snapshot: Record<string, string> = {};
  for (const key of KNOWN_CONFIG_KEYS) {
    if (isSecretConfigKey(key) || isEnvOnlyConfigKey(key)) continue;
    const raw = firstSetValue(key, sources);
    if (raw === undefined) continue;
    snapshot[key] = scrubConfigValue(key, raw);
  }
  return snapshot;
}

export interface RedactedBugBundleInput {
  readonly version: string;
  readonly generatedAt: string;
  readonly paperTrading: boolean;
  readonly proposalMode: string;
  readonly safetyPause: HarnessReadModel["safetyPause"];
  readonly safetyPauseReadFailed: boolean;
  readonly nonSecretConfig: Readonly<Record<string, string>>;
  readonly decisions: HarnessReadModel["recentDecisions"];
  readonly settlements: {
    readonly summary: HarnessReadModel["settlements"];
    readonly jobs: HarnessReadModel["autonomous"]["settlements"];
  };
  readonly ledger: {
    readonly openCount: number;
    readonly closedCount: number | null;
    readonly realizedPnlUsd: number;
    readonly positionsReadFailed: boolean;
  };
}

export interface RedactedBugBundle {
  readonly schemaVersion: 1;
  readonly redacted: true;
  readonly generatedAt: string;
  readonly version: string;
  readonly paperTrading: boolean;
  readonly proposalMode: string;
  readonly safetyPause: {
    readonly active: boolean;
    readonly reason: string;
    readonly triggeredAt: string;
    readonly resolvedAt: string | null;
  } | null;
  readonly safetyPauseReadFailed: boolean;
  readonly nonSecretConfig: Readonly<Record<string, string>>;
  readonly gateRejectionHistogram: ReadonlyArray<{
    readonly tag: string;
    readonly count: number;
  }>;
  readonly recentDecisions: ReadonlyArray<{
    readonly timestamp: string;
    readonly cycleId: string;
    readonly action: string;
    readonly pool: string;
    readonly poolAddress: string;
    readonly confidence: number;
    readonly reasoning: string;
    readonly executed: boolean;
    readonly paperTrading: boolean;
    readonly positionId: string | null;
    readonly error: string | null;
    readonly ruleIds: ReadonlyArray<string>;
    readonly gateTag: string | null;
  }>;
  readonly settlementSummary: {
    readonly countsByStatus: Readonly<Record<SettlementJobStatus, number>>;
    readonly total: number;
    readonly readFailed: boolean;
    readonly pendingCount: number;
    readonly pendingNotionalUsd: number | null;
    readonly pendingUnpricedCount: number;
  };
  readonly ledgerSummary: {
    readonly openCount: number;
    readonly closedCount: number | null;
    readonly realizedPnlUsd: number;
    readonly positionsReadFailed: boolean;
  };
}

/** Build the deterministic `GET /v1/bug-bundle` packet. */
export function buildRedactedBugBundle(input: RedactedBugBundleInput): RedactedBugBundle {
  return {
    schemaVersion: 1,
    redacted: true,
    generatedAt: input.generatedAt,
    version: input.version,
    paperTrading: input.paperTrading,
    proposalMode: input.proposalMode,
    safetyPause: redactSafetyPause(input.safetyPause),
    safetyPauseReadFailed: input.safetyPauseReadFailed,
    nonSecretConfig: filterConfigSnapshot(input.nonSecretConfig),
    gateRejectionHistogram: buildGateRejectionHistogram(input.decisions),
    recentDecisions: input.decisions.slice(0, MAX_DECISIONS).map(redactDecision),
    settlementSummary: buildSettlementSummary(input.settlements),
    ledgerSummary: {
      openCount: nonNegativeInteger(input.ledger.openCount),
      closedCount:
        input.ledger.closedCount === null ? null : nonNegativeInteger(input.ledger.closedCount),
      realizedPnlUsd: finiteOrZero(input.ledger.realizedPnlUsd),
      positionsReadFailed: input.ledger.positionsReadFailed,
    },
  };
}

function firstSetValue(
  key: string,
  sources: ReadonlyArray<Readonly<Record<string, string | undefined>>>,
): string | undefined {
  for (const source of sources) {
    const value = source[key];
    if (value !== undefined && value.trim() !== "") return value;
  }
  return undefined;
}

function scrubConfigValue(key: string, value: string): string {
  return scrubCompanionText(redactConfigValue(key, value));
}

function filterConfigSnapshot(input: Readonly<Record<string, string>>) {
  const snapshot: Record<string, string> = {};
  const keys = Object.keys(input)
    .filter(
      (key) => KNOWN_CONFIG_KEY_SET.has(key) && !isSecretConfigKey(key) && !isEnvOnlyConfigKey(key),
    )
    .sort();
  for (const key of keys) {
    const value = input[key];
    if (value === undefined || value === "") continue;
    snapshot[key] = scrubConfigValue(key, value);
  }
  return snapshot;
}

function gateTags(reasoning: string): string[] {
  return extractGateTags(reasoning);
}

function buildGateRejectionHistogram(
  decisions: HarnessReadModel["recentDecisions"],
): ReadonlyArray<{ readonly tag: string; readonly count: number }> {
  const counts = new Map<string, number>();
  for (const decision of decisions) {
    if (decision.executed) continue;
    for (const tag of gateTags(decision.reasoning)) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag));
}

function redactDecision(decision: HarnessReadModel["recentDecisions"][number]) {
  return {
    timestamp: decision.timestamp,
    cycleId: decision.cycleId,
    action: decision.action,
    pool: decision.pool,
    poolAddress: decision.poolAddress,
    confidence: finiteOrZero(decision.confidence),
    reasoning: scrubCompanionText(decision.reasoning, MAX_REASONING_CHARS),
    executed: decision.executed,
    paperTrading: decision.paperTrading,
    positionId: decision.positionId,
    error: decision.error === null ? null : scrubCompanionText(decision.error, MAX_REASONING_CHARS),
    ruleIds: [...decision.ruleIds],
    gateTag: extractGateTag(decision.reasoning),
  };
}

function redactSafetyPause(
  pause: HarnessReadModel["safetyPause"],
): RedactedBugBundle["safetyPause"] {
  if (pause === null) return null;
  return {
    active: pause.active,
    reason: scrubCompanionText(pause.reason, MAX_REASONING_CHARS),
    triggeredAt: pause.triggeredAt,
    resolvedAt: pause.resolvedAt,
  };
}

function buildSettlementSummary(input: {
  readonly summary: HarnessReadModel["settlements"];
  readonly jobs: HarnessReadModel["autonomous"]["settlements"];
}): RedactedBugBundle["settlementSummary"] {
  const countsByStatus: Record<SettlementJobStatus, number> = {
    pending: 0,
    prepared: 0,
    submitted: 0,
    confirmed: 0,
    retryable: 0,
    terminal: 0,
  };
  for (const job of input.jobs) countsByStatus[job.status] += 1;
  return {
    countsByStatus,
    total: input.jobs.length,
    readFailed: input.summary.readFailed,
    pendingCount: nonNegativeInteger(input.summary.pendingCount),
    pendingNotionalUsd:
      input.summary.pendingNotionalUsd === null
        ? null
        : finiteOrZero(input.summary.pendingNotionalUsd),
    pendingUnpricedCount: nonNegativeInteger(input.summary.pendingUnpricedCount),
  };
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function nonNegativeInteger(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}
