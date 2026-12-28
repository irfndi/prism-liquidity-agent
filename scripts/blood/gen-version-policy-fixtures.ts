// Generates the Blood parity fixture table for the version-policy ENTER-gate
// kernels (`native/blood/version_policy_kernels.blood`).
//
// Oracles:
// - frozen fixture-authoring copy of the retired `versionPolicyBlocksAction`
//   predicate (the `version-policy` family is Blood-primary; Phase 4 batch 12)
// - `evaluateVersionPolicy` in `engine/version-policy.ts` over all 128 state
//   combinations of the fail-open gate conjunction
//
// Regenerate with: bun run scripts/blood/gen-version-policy-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateVersionPolicy,
  type EvaluateVersionPolicyInput,
} from "../../engine/version-policy.js";

/** Frozen fixture-authoring copy of the retired action-block predicate. */
function frozenVersionPolicyBlocksAction(action: string, blocksEnter: boolean): boolean {
  return action === "ENTER" && blocksEnter;
}

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/version-policy-cases.json",
);

const NOW = 2_000_000_000_000;

const ACTIONS: ReadonlyArray<readonly [number, string]> = [
  [1, "ENTER"],
  [2, "EXIT"],
  [3, "REBALANCE"],
  [4, "HOLD"],
  [5, "SETTLEMENT"],
  [6, "CLAIM"],
  [7, "RECONCILE"],
  [8, "CLOSE"],
];

interface ActionRow {
  readonly name: string;
  readonly action: string;
  readonly action_code: number;
  readonly blocks_enter: boolean;
  readonly expected_blocked: boolean;
}

interface StateRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly override_flag: boolean;
  readonly valid: boolean;
  readonly fresh: boolean;
  readonly verified: boolean;
  readonly in_grace: boolean;
  readonly version_below: boolean;
  readonly expected_blocks_enter: boolean;
}

function policyFor(inGrace: boolean): string {
  return JSON.stringify({
    schemaVersion: 1,
    channel: "stable",
    minSupported: "2.0.0",
    recommended: "2.1.0",
    graceDays: inGrace ? 1 : 0,
    publishedAt: new Date(NOW - 1_000).toISOString(),
  });
}

interface PolicyState {
  readonly enabled: boolean;
  readonly override: boolean;
  readonly valid: boolean;
  readonly fresh: boolean;
  readonly verified: boolean;
  readonly inGrace: boolean;
  readonly versionBelow: boolean;
}

function evaluationInput(state: PolicyState): EvaluateVersionPolicyInput {
  return {
    currentVersion: state.versionBelow ? "1.0.0" : "2.0.0",
    nowMs: NOW,
    enabled: state.enabled,
    override: state.override,
    raw: state.valid ? policyFor(state.inGrace) : "{not-valid-json",
    signature: null,
    cachedAtMs: state.fresh ? NOW : NOW - 300_000_000,
    firstObservedAtMs: NOW,
    cacheMaxAgeMs: 259_200_000,
    requireSignature: !state.verified,
    publicKeyPem: "",
    forceHalt: null,
  };
}

const blocksAction: ActionRow[] = [];
for (const [code, action] of ACTIONS) {
  for (const blocksEnter of [false, true]) {
    blocksAction.push({
      name: `action-${code}-${action.toLowerCase()}-blocks-${blocksEnter ? 1 : 0}`,
      action,
      action_code: code,
      blocks_enter: blocksEnter,
      expected_blocked: frozenVersionPolicyBlocksAction(action, blocksEnter),
    });
  }
}
for (const code of [0, 9, 255]) {
  for (const blocksEnter of [false, true]) {
    const action = "UNKNOWN_ACTION";
    blocksAction.push({
      name: `action-${code}-unknown-blocks-${blocksEnter ? 1 : 0}`,
      action,
      action_code: code,
      blocks_enter: blocksEnter,
      expected_blocked: frozenVersionPolicyBlocksAction(action, blocksEnter),
    });
  }
}

const blocksEnter: StateRow[] = [];
for (let mask = 0; mask < 128; mask += 1) {
  const bit = (index: number): boolean => ((mask >> index) & 1) === 1;
  const state: PolicyState = {
    enabled: bit(0),
    override: bit(1),
    valid: bit(2),
    fresh: bit(3),
    verified: bit(4),
    inGrace: bit(5),
    versionBelow: bit(6),
  };
  const expected = evaluateVersionPolicy(evaluationInput(state)).blocksEnter;
  const conjunction =
    state.enabled &&
    !state.override &&
    state.valid &&
    state.fresh &&
    state.verified &&
    !state.inGrace &&
    state.versionBelow;
  if (expected !== conjunction) {
    throw new Error(
      `state ${mask}: evaluateVersionPolicy ${expected} != conjunction ${conjunction}`,
    );
  }
  blocksEnter.push({
    name: `state-${mask}`,
    enabled: state.enabled,
    override_flag: state.override,
    valid: state.valid,
    fresh: state.fresh,
    verified: state.verified,
    in_grace: state.inGrace,
    version_below: state.versionBelow,
    expected_blocks_enter: expected,
  });
}

writeFileSync(
  FIXTURE_PATH,
  `${JSON.stringify({ blocks_action: blocksAction, blocks_enter: blocksEnter }, null, 2)}\n`,
  "utf8",
);
process.stdout.write(
  `version-policy fixtures: ${blocksAction.length} action + ${blocksEnter.length} state rows\n`,
);
