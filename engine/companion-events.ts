/**
 * In-process companion event bus.
 *
 * External/DIY companion bots (Telegram, Discord, Slack, OpenClaw, custom
 * dashboards) consume a versioned, read-only SSE stream from the loopback
 * status server. The scan loop reports lifecycle edges here; the HTTP server
 * subscribes and serializes them. Everything on this bus is observation-only:
 *
 * - `emit` is synchronous and never throws into the scan/exit loop (each
 *   subscriber is isolated, and a subscriber that throws is dropped).
 * - history is a bounded ring (last `COMPANION_EVENT_MAX_HISTORY` events) for
 *   `Last-Event-ID` replay, so a slow/absent consumer can never grow memory.
 * - subscribers are bounded (`COMPANION_EVENT_MAX_CLIENTS`); the SSE handler
 *   turns a full bus into a clean 503 instead of unbounded sockets.
 *
 * Payloads must be structured, bot-ready fields only — never free-form
 * reasoning, secrets, wallet keys, RPC URLs, or filesystem paths.
 */

import type { JsonValue } from "./types.js";

export const COMPANION_EVENT_SCHEMA_VERSION = 1;

/** Hard cap on concurrent SSE subscribers (bus-wide). */
export const COMPANION_EVENT_MAX_CLIENTS = 16;

/** Ring-buffer size used for `Last-Event-ID` replay. */
const COMPANION_EVENT_MAX_HISTORY = 50;

/** Upper bound on remembered proposal ids for creation-edge de-duplication. */
const COMPANION_PROPOSAL_MEMORY_LIMIT = 200;

export type CompanionEventType =
  | "position.opened"
  | "position.closed"
  | "position.rebalanced"
  | "position.oor"
  | "safety_pause.triggered"
  | "safety_pause.resolved"
  | "scan.completed"
  | "proposal.created";

/** Lane taxonomy shared by versioned position projections and events. */
export type CompanionLane = "normal" | "hot-window" | "launch" | "fallen-angel";

export type CompanionEventPayload = Readonly<Record<string, JsonValue>>;

export interface CompanionEvent {
  readonly schemaVersion: typeof COMPANION_EVENT_SCHEMA_VERSION;
  /** Monotonic per-process id; the SSE `id:` field and replay cursor. */
  readonly id: number;
  readonly type: CompanionEventType;
  readonly timestamp: string;
  readonly payload: CompanionEventPayload;
}

export type CompanionEventListener = (event: CompanionEvent) => void;

/** Normalize a stored position-mode string into the four known lanes. */
export function companionLaneFor(mode: string | null | undefined): CompanionLane {
  switch (mode) {
    case "hot-window":
    case "launch":
    case "fallen-angel":
      return mode;
    default:
      return "normal";
  }
}

/** Minimal position identity/range shape shared by the lifecycle emitters. */
export interface CompanionPositionRef {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly positionMode?: string | null | undefined;
  readonly depositedUsd: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
}

export type CompanionTradeMode = "live" | "paper";

function positionPair(position: CompanionPositionRef): string {
  return `${position.tokenXSymbol}/${position.tokenYSymbol}`;
}

function positionActiveBin(position: CompanionPositionRef): number | null {
  return Number.isFinite(position.activeBinId) ? position.activeBinId : null;
}

/** Safe ISO timestamp: a corrupt epoch never throws into the trading loop. */
function isoAt(value: number): string {
  return new Date(Number.isFinite(value) ? value : Date.now()).toISOString();
}

/** `position.opened` — emitted only after the ENTER row is persisted. */
export function emitPositionOpenedEvent(
  position: CompanionPositionRef,
  mode: CompanionTradeMode,
): void {
  emitCompanionEvent("position.opened", {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    pair: positionPair(position),
    lane: companionLaneFor(position.positionMode),
    mode,
    entryUsd: Number.isFinite(position.depositedUsd) ? position.depositedUsd : 0,
    lowerBinId: position.lowerBinId,
    upperBinId: position.upperBinId,
    activeBinId: positionActiveBin(position),
  });
}

/** `position.closed` — realized figures are null when the close was unpriced. */
export function emitPositionClosedEvent(
  position: CompanionPositionRef,
  input: {
    readonly mode: CompanionTradeMode;
    readonly realizedPnlUsd: number | null;
    readonly realizedPnlSol: number | null;
    readonly reason?: string | undefined;
  },
): void {
  emitCompanionEvent("position.closed", {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    pair: positionPair(position),
    lane: companionLaneFor(position.positionMode),
    mode: input.mode,
    realizedPnlUsd: input.realizedPnlUsd,
    realizedPnlSol: input.realizedPnlSol,
    reason: input.reason ?? null,
  });
}

/**
 * `position.rebalanced` — the persisted reshaped range plus the CURRENT pool
 * bin observed at the rebalance. The stored `position.activeBinId` is the
 * ENTRY anchor valuation uses, so it must never be reported as the current bin.
 */
export function emitPositionRebalancedEvent(
  position: CompanionPositionRef,
  mode: CompanionTradeMode,
  activeBinId: number | null,
): void {
  emitCompanionEvent("position.rebalanced", {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    pair: positionPair(position),
    lane: companionLaneFor(position.positionMode),
    mode,
    lowerBinId: position.lowerBinId,
    upperBinId: position.upperBinId,
    activeBinId: Number.isFinite(activeBinId) ? activeBinId : null,
  });
}

/** `position.oor` — one event per out-of-range transition, side included. */
export function emitPositionOorEvent(
  position: CompanionPositionRef,
  input: {
    readonly side: string | null;
    readonly activeBinId: number;
    readonly lowerBinId: number;
    readonly upperBinId: number;
  },
): void {
  const side = input.side === "above" || input.side === "below" ? input.side : null;
  emitCompanionEvent("position.oor", {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    pair: positionPair(position),
    lane: companionLaneFor(position.positionMode),
    side,
    activeBinId: input.activeBinId,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
  });
}

// Seed from wall-clock milliseconds so ids stay monotonic across a daemon
// restart too: a reconnecting EventSource's Last-Event-ID from before the
// restart cannot suppress every new event behind a reset counter.
let nextEventId = Date.now();
const history: CompanionEvent[] = [];
const listeners = new Set<CompanionEventListener>();

/**
 * Publish one event to the ring buffer and every live subscriber. Never
 * throws and never awaits: a subscriber error is isolated and its event is
 * still delivered to the remaining subscribers.
 */
export function emitCompanionEvent(
  type: CompanionEventType,
  payload: CompanionEventPayload,
  at: number = Date.now(),
): CompanionEvent {
  const event: CompanionEvent = {
    schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
    id: nextEventId,
    type,
    timestamp: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(),
    payload,
  };
  nextEventId += 1;
  history.push(event);
  if (history.length > COMPANION_EVENT_MAX_HISTORY) {
    history.splice(0, history.length - COMPANION_EVENT_MAX_HISTORY);
  }
  // Iterate directly: emitting does not add listeners, and a listener that
  // unsubscribes (itself or a sibling) is safe to mutate the set mid-iteration.
  // A listener that throws is a dead client: drop it so one broken observer
  // cannot cost work on every future event.
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      listeners.delete(listener);
    }
  }
  return event;
}

/**
 * Register an event listener. Returns null when the bus is at
 * `COMPANION_EVENT_MAX_CLIENTS` so the caller can answer 503 cleanly.
 */
export function subscribeCompanionEvents(listener: CompanionEventListener): (() => void) | null {
  if (listeners.size >= COMPANION_EVENT_MAX_CLIENTS) return null;
  listeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    listeners.delete(listener);
  };
}

/**
 * Buffered events strictly newer than `lastEventId`, oldest first. A cursor
 * older than the retained ring returns every retained event (bounded best
 * effort — the client also has the REST v1 snapshots).
 */
export function companionEventsAfter(lastEventId: number): ReadonlyArray<CompanionEvent> {
  if (!Number.isFinite(lastEventId) || lastEventId < 0) return [];
  return history.filter((event) => event.id > lastEventId);
}

/** Serialize one event as a standards-compliant SSE frame. Pure. */
export function formatSseEvent(event: CompanionEvent): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export interface SafetyPauseState {
  readonly reason: string;
  readonly triggeredAt: number;
  readonly resolvedAt: number | null;
}

export interface SafetyPauseTransition extends SafetyPauseState {
  readonly kind: "triggered" | "resolved";
}

let pauseStateSeeded = false;
let lastSafetyPause: SafetyPauseState | null = null;

function snapshotSafetyPause(pause: SafetyPauseState | null): SafetyPauseState | null {
  if (pause === null) return null;
  return {
    reason: pause.reason,
    triggeredAt: pause.triggeredAt,
    resolvedAt: pause.resolvedAt,
  };
}

function sameActivePause(previous: SafetyPauseState | null, next: SafetyPauseState): boolean {
  return (
    previous !== null &&
    previous.resolvedAt === null &&
    previous.reason === next.reason &&
    previous.triggeredAt === next.triggeredAt
  );
}

function emitSafetyPauseTriggered(pause: SafetyPauseState): void {
  emitCompanionEvent("safety_pause.triggered", {
    reason: pause.reason,
    triggeredAt: isoAt(pause.triggeredAt),
  });
}

function emitSafetyPauseResolved(pause: SafetyPauseState, resolvedAt: number | null): void {
  emitCompanionEvent("safety_pause.resolved", {
    reason: pause.reason,
    triggeredAt: isoAt(pause.triggeredAt),
    resolvedAt: resolvedAt === null ? null : isoAt(resolvedAt),
  });
}

/**
 * Emit `safety_pause.triggered` / `safety_pause.resolved` on real transitions.
 *
 * The engine calls this at each completed cycle with its in-memory pause
 * latch; the module keeps the last observed state so a latched pause is
 * reported once instead of once per cycle. The first observation never emits
 * a resolution, but does report an already-armed pause (a bot connecting to a
 * paused engine should know). Payloads intentionally omit wallet/agent
 * identity.
 */
export function emitSafetyPauseTransition(
  pause: SafetyPauseState | null,
): SafetyPauseTransition | null {
  const next = snapshotSafetyPause(pause);
  const previous = lastSafetyPause;
  const seeded = pauseStateSeeded;
  pauseStateSeeded = true;
  lastSafetyPause = next;

  if (next === null) {
    if (seeded && previous !== null && previous.resolvedAt === null) {
      emitSafetyPauseResolved(previous, null);
      return { ...previous, kind: "resolved" };
    }
    return null;
  }
  if (next.resolvedAt === null) {
    if (!seeded || !sameActivePause(previous, next)) {
      emitSafetyPauseTriggered(next);
      return { ...next, kind: "triggered" };
    }
    return null;
  }
  if (seeded && sameActivePause(previous, next)) {
    emitSafetyPauseResolved(next, next.resolvedAt);
    return { ...next, kind: "resolved" };
  }
  return null;
}

interface ProposalCreatedInput {
  readonly proposalId: string;
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly source: string;
  readonly proposedAt: number;
  readonly expiresAt: number;
}

const seenProposalIds = new Set<string>();
let proposalObservationSeeded = false;

/**
 * Bound the seen-set to retired proposal ids only.
 *
 * Ids still present in the live queue are always retained: an unchanged queue
 * larger than the memory limit must never evict its own successors and re-emit
 * every `proposal.created` on the next poll. Retired ids are evicted oldest
 * first (insertion order) down to the limit, so memory stays bounded by
 * `max(queue size, limit)`.
 */
function pruneRetiredProposalIds(queuedIds: ReadonlySet<string>): void {
  if (seenProposalIds.size <= COMPANION_PROPOSAL_MEMORY_LIMIT) return;
  for (const proposalId of seenProposalIds) {
    if (seenProposalIds.size <= COMPANION_PROPOSAL_MEMORY_LIMIT) return;
    if (queuedIds.has(proposalId)) continue;
    seenProposalIds.delete(proposalId);
  }
}

/**
 * Emit `proposal.created` for proposals this process has not observed before.
 *
 * Proposals are written by separate CLI/MCP processes, so the daemon observes
 * them when it refreshes the queue each cycle. The first observation only
 * seeds the seen-set: rows that already existed at startup are not reported as
 * newly created.
 */
function emitProposalCreatedEvents(proposals: ReadonlyArray<ProposalCreatedInput>): void {
  const queuedIds = new Set(proposals.map((proposal) => proposal.proposalId));
  pruneRetiredProposalIds(queuedIds);
  if (!proposalObservationSeeded) {
    proposalObservationSeeded = true;
    for (const proposal of proposals) seenProposalIds.add(proposal.proposalId);
    return;
  }
  for (const proposal of proposals) {
    if (seenProposalIds.has(proposal.proposalId)) continue;
    seenProposalIds.add(proposal.proposalId);
    emitCompanionEvent("proposal.created", {
      proposalId: proposal.proposalId,
      poolAddress: proposal.poolAddress,
      action: proposal.action,
      confidence: Number.isFinite(proposal.confidence) ? proposal.confidence : 0,
      source: proposal.source,
      proposedAt: isoAt(proposal.proposedAt),
      expiresAt: isoAt(proposal.expiresAt),
    });
  }
  pruneRetiredProposalIds(queuedIds);
}

/**
 * Observe one COMPLETED proposal-queue read.
 *
 * `null` means the read failed. A failed read is not an empty queue: passing
 * its `[]` placeholder here would seed the seen-set (or advance it) and the
 * next successful read would announce every existing proposal as newly
 * created. Callers keep the snapshot fallback themselves; this observation
 * only advances on proven read success.
 */
export function observeProposalQueue(proposals: ReadonlyArray<ProposalCreatedInput> | null): void {
  if (proposals === null) return;
  emitProposalCreatedEvents(proposals);
}
