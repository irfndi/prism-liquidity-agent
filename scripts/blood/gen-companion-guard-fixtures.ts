// Generates the Blood parity fixture table for the W16 companion command-guard
// integer kernel (`native/blood/companion_guard_kernels.blood`).
//
// Oracle: `scripts/blood/oracle-companion-guard.ts`
// (`evaluateCompanionCommandGuard`, with the bot-facing
// `authorizeCompanionCommand` projection re-checked by the parity driver). The
// production TS twin was retired in Phase 4 batch 13 when the family went
// Blood primary. Every row stores the kernel projection (chat allowlist
// membership, command code, key class) beside the raw chat/key inputs, so the
// parity gate can re-derive both the projection and the expected verdict on
// every run.
//
// Regenerate with: bun run scripts/blood/gen-companion-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPANION_COMMAND_CODES,
  COMPANION_GUARD_VERDICT_CODES,
  type CompanionCommand,
} from "../../engine/companion-guard.js";
import {
  companionGuardCaseRow,
  type CompanionGuardCaseInput,
  type CompanionGuardCaseRow,
} from "./companion-guard-projection.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/companion-guard-cases.json",
);

const ALLOWED_CHATS: ReadonlyArray<string> = ["424242", "1001"];
const NOW = 1_760_000_000_000;
const TTL = 60_000;
const EXPIRES = NOW + TTL;

const BASE: CompanionGuardCaseInput = {
  name: "base",
  chat_id: "424242",
  allowlisted_chat_ids: ALLOWED_CHATS,
  command: "status",
  command_code_override: null,
  mutations_enabled: false,
  config_key: null,
  confirmed: false,
  now_ms: NOW,
  expires_at_ms: EXPIRES,
  ttl_ms: TTL,
};

const rows: CompanionGuardCaseRow[] = [];

function add(name: string, overrides: Partial<CompanionGuardCaseInput>): void {
  rows.push(companionGuardCaseRow({ ...BASE, ...overrides, name }));
}

const ALL_COMMANDS: ReadonlyArray<CompanionCommand> = [
  "open",
  "scan",
  "status",
  "pnl",
  "audit",
  "config-show",
  "proposals",
  "issue",
  "propose",
  "approve",
  "reject",
  "close",
  "pause",
  "resume",
  "config-set",
];

// ─── every command × chat allowlist × mutation opt-in ──────────────────────

for (const command of ALL_COMMANDS) {
  for (const allowed of [true, false]) {
    for (const mutations of [true, false]) {
      add(`cmd-${command}-chat${allowed ? 1 : 0}-mut${mutations ? 1 : 0}`, {
        command,
        chat_id: allowed ? "424242" : "999999",
        mutations_enabled: mutations,
        // Approvals need a valid confirmation to reach allowed-mutation; the
        // dedicated approval grid below owns the confirmation/expiry axes.
        confirmed: true,
      });
    }
  }
}

// ─── approval confirmation + expiry grid ───────────────────────────────────

for (const command of ["approve", "reject", "close"] as const) {
  for (const confirmed of [true, false]) {
    add(`approval-${command}-confirmed${confirmed ? 1 : 0}-fresh-deadline-equal`, {
      command,
      mutations_enabled: true,
      confirmed,
      now_ms: EXPIRES,
      expires_at_ms: EXPIRES,
      ttl_ms: TTL,
    });
    add(`approval-${command}-confirmed${confirmed ? 1 : 0}-fresh-ttl-one`, {
      command,
      mutations_enabled: true,
      confirmed,
      now_ms: NOW,
      expires_at_ms: NOW + 1,
      ttl_ms: 1,
    });
    add(`approval-${command}-confirmed${confirmed ? 1 : 0}-expired-past-deadline`, {
      command,
      mutations_enabled: true,
      confirmed,
      now_ms: EXPIRES + 1,
      expires_at_ms: EXPIRES,
      ttl_ms: TTL,
    });
    add(`approval-${command}-confirmed${confirmed ? 1 : 0}-expired-zero-ttl`, {
      command,
      mutations_enabled: true,
      confirmed,
      ttl_ms: 0,
    });
    add(`approval-${command}-confirmed${confirmed ? 1 : 0}-expired-negative-ttl`, {
      command,
      mutations_enabled: true,
      confirmed,
      ttl_ms: -1,
    });
  }
  // Expiry is a hard deny even while mutations are disabled (disabled wins).
  add(`approval-${command}-mutations-disabled`, {
    command,
    mutations_enabled: false,
    confirmed: true,
  });
}

// ─── config-set key classes ────────────────────────────────────────────────

const CONFIG_KEYS: ReadonlyArray<string> = [
  "MAX_OPEN_POSITIONS",
  "CONFIDENCE_THRESHOLD",
  "TRAILING_STOP_PCT",
  "WALLET_PRIVATE_KEY",
  "SOLANA_RPC_URL",
  "PAPER_TRADING",
  "DLMM_PRO_LIVE_ENABLED",
  "RAYDIUM_LIVE_ENABLED",
  "TELEGRAM_BOT_TOKEN",
  "BOT_API_SECRET",
  "PRISM_CONFIG_DIR",
  "JUPITER_API_KEY",
  "ALERT_WEBHOOK_URL",
  "AUTONOMOUS_TOKEN_MODE",
  "WATCHLIST_POOLS",
  "TOTALLY_UNKNOWN_KEY",
  "",
  "max_open_positions",
];

for (const key of CONFIG_KEYS) {
  const slug = key.length === 0 ? "empty" : key.toLowerCase();
  for (const mutations of [true, false]) {
    for (const allowed of [true, false]) {
      add(`config-${slug}-mut${mutations ? 1 : 0}-chat${allowed ? 1 : 0}`, {
        command: "config-set",
        config_key: key,
        mutations_enabled: mutations,
        chat_id: allowed ? "424242" : "999999",
        confirmed: true,
      });
    }
  }
}

// ─── unknown command codes ─────────────────────────────────────────────────

for (const code of [0, 16, 99]) {
  for (const mutations of [true, false]) {
    for (const allowed of [true, false]) {
      add(`unknown-code-${code}-mut${mutations ? 1 : 0}-chat${allowed ? 1 : 0}`, {
        command: null,
        command_code_override: code,
        chat_id: allowed ? "424242" : "999999",
        mutations_enabled: mutations,
        confirmed: true,
      });
    }
  }
}

// ─── chat edge cases ───────────────────────────────────────────────────────

add("chat-empty-id", { chat_id: "", command: "status" });
add("chat-whitespace-id", { chat_id: "   ", command: "status" });
add("chat-empty-allowlist", {
  chat_id: "424242",
  allowlisted_chat_ids: [],
  command: "status",
});
add("chat-second-allowlisted-id", { chat_id: "1001", command: "pnl" });
add("chat-superstring-not-allowed", { chat_id: "4242420", command: "status" });

// ─── seeded sweep ──────────────────────────────────────────────────────────

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = seeded(0x16c0);
const pick = <T>(values: ReadonlyArray<T>): T => values[Math.floor(rand() * values.length)]!;

const sweepChats = ["424242", "999999", "", "1001"] as const;
const sweepCommands = ALL_COMMANDS;
const sweepKeys = CONFIG_KEYS;
const sweepTimes = [0, 1, -1, TTL, EXPIRES - NOW, 86_400_000] as const;

for (let i = 0; i < 600; i += 1) {
  const command = pick(sweepCommands);
  add(`seeded-${i}`, {
    command,
    chat_id: pick(sweepChats),
    mutations_enabled: rand() < 0.5,
    config_key: command === "config-set" ? pick(sweepKeys) : null,
    confirmed: rand() < 0.5,
    now_ms: NOW + pick(sweepTimes),
    expires_at_ms: NOW + pick(sweepTimes),
    ttl_ms: pick(sweepTimes),
  });
}

// Sanity: every verdict code appears, so the sweep is not silently single-branch.
const seen = new Set(rows.map((row) => row.expected_code));
for (const code of Object.values(COMPANION_GUARD_VERDICT_CODES)) {
  if (!seen.has(code)) throw new Error(`companion-guard fixture misses verdict code ${code}`);
}

const knownCodes = new Set<number>(Object.values(COMPANION_COMMAND_CODES));
if (knownCodes.size !== 15) {
  throw new Error(`companion-guard fixture command table changed: ${knownCodes.size} codes`);
}

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`, "utf8");
process.stderr.write(`companion-guard fixture: ${rows.length} rows\n`);
