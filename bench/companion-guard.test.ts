import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BloodKernelWorker } from "../engine/blood-kernels-worker.js";
import { authorizeCompanionCommandKernel } from "../engine/blood-policy-kernels.js";
import {
  COMPANION_APPROVAL_COMMANDS,
  COMPANION_COMMANDS,
  COMPANION_COMMAND_CODES,
  COMPANION_GUARD_VERDICT_CODES,
  COMPANION_HARD_BLOCKED_CONFIG_KEYS,
  classifyCompanionConfigKey,
  companionCommandCode,
  companionCommandName,
  type CompanionCommand,
  type CompanionCommandRequest,
} from "../engine/companion-guard.js";
import {
  buildCompanionOpenCard,
  buildCompanionPnlCard,
  flattenCompanionCard,
  renderCompanionCard,
  type CompanionOpenCardPositionInput,
} from "../engine/companion-cards.js";
import { companionGuard } from "../scripts/blood/parity-companion-guard.js";
import { COMPANION_CARD_CASES } from "../scripts/blood/parity-companion-card.js";
import { evaluateCompanionCommandGuard } from "../scripts/blood/oracle-companion-guard.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NOW = 1_760_000_000_000;
const TTL = 60_000;
const EXPIRES = NOW + TTL;
const ALLOWED_CHAT = "424242";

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

const READ_COMMANDS: ReadonlyArray<CompanionCommand> = [
  "open",
  "scan",
  "status",
  "pnl",
  "audit",
  "config-show",
  "proposals",
  "issue",
];

const MUTATION_COMMANDS: ReadonlyArray<CompanionCommand> = [
  "propose",
  "approve",
  "reject",
  "close",
  "pause",
  "resume",
  "config-set",
];

const POSITION: CompanionOpenCardPositionInput = {
  pair: "SOL/USDC",
  lane: "normal",
  inRange: true,
  oorSide: null,
  entryUsd: 50,
  currentUsd: 52.34,
  feesUsd: 0.42,
  unrealizedPnlUsd: 2.76,
  unrealizedPnlPct: 5.52,
  ageMinutes: 192,
};

function baseRequest(overrides: Partial<CompanionCommandRequest> = {}): CompanionCommandRequest {
  return {
    chatId: ALLOWED_CHAT,
    allowlistedChatIds: [ALLOWED_CHAT, "1001"],
    command: "status",
    mutationsEnabled: false,
    configKey: null,
    confirmed: false,
    nowMs: NOW,
    expiresAtMs: EXPIRES,
    ttlMs: TTL,
    ...overrides,
  };
}

describe("companion command guard: chat allowlist", () => {
  it("denies every command for an unallowlisted chat, including reads", async () => {
    for (const command of ALL_COMMANDS) {
      const decision = await authorizeCompanionCommandKernel(
        baseRequest({ chatId: "999999", command, mutationsEnabled: true, confirmed: true }),
      );
      expect(decision.verdict, command).toBe("unallowlisted-chat");
      expect(decision.code).toBe(COMPANION_GUARD_VERDICT_CODES["unallowlisted-chat"]);
      expect(decision.allowed).toBe(false);
    }
  });

  it("never treats an empty or whitespace chat id as allowlisted", async () => {
    for (const chatId of ["", "   "]) {
      const decision = await authorizeCompanionCommandKernel(
        baseRequest({ chatId, allowlistedChatIds: ["", "   "] }),
      );
      expect(decision.verdict, JSON.stringify(chatId)).toBe("unallowlisted-chat");
    }
  });

  it("requires an exact allowlist match (no prefix match)", async () => {
    expect(
      (await authorizeCompanionCommandKernel(baseRequest({ chatId: "4242420" }))).verdict,
    ).toBe("unallowlisted-chat");
    expect((await authorizeCompanionCommandKernel(baseRequest({ chatId: "1001" }))).verdict).toBe(
      "allowed-read",
    );
  });
});

describe("companion command guard: read-only default", () => {
  it("allows every read command for an allowlisted chat", async () => {
    for (const command of READ_COMMANDS) {
      const decision = await authorizeCompanionCommandKernel(baseRequest({ command }));
      expect(decision.verdict, command).toBe("allowed-read");
      expect(decision.commandClass).toBe("read");
      expect(decision.allowed).toBe(true);
      expect(decision.requiresConfirmation).toBe(false);
    }
  });

  it("denies every mutation command while mutations are disabled", async () => {
    for (const command of MUTATION_COMMANDS) {
      const decision = await authorizeCompanionCommandKernel(
        baseRequest({ command, mutationsEnabled: false, confirmed: true }),
      );
      expect(decision.verdict, command).toBe("mutations-disabled");
      expect(decision.commandClass).toBe("mutation");
      expect(decision.allowed).toBe(false);
    }
  });

  it("allows non-approval mutations once mutations are enabled", async () => {
    for (const command of ["propose", "pause", "resume"] as const) {
      const decision = await authorizeCompanionCommandKernel(
        baseRequest({ command, mutationsEnabled: true }),
      );
      expect(decision.verdict, command).toBe("allowed-mutation");
    }
    const safeConfig = await authorizeCompanionCommandKernel(
      baseRequest({
        command: "config-set",
        mutationsEnabled: true,
        configKey: "MAX_OPEN_POSITIONS",
      }),
    );
    expect(safeConfig.verdict).toBe("allowed-mutation");
  });
});

describe("companion command guard: sensitive config keys", () => {
  it("classifies the named hard-blocked keys as blocked even with mutations enabled", async () => {
    for (const key of COMPANION_HARD_BLOCKED_CONFIG_KEYS) {
      expect(classifyCompanionConfigKey(key), key).toBe("blocked-sensitive");
      const decision = await authorizeCompanionCommandKernel(
        baseRequest({ command: "config-set", mutationsEnabled: true, configKey: key }),
      );
      expect(decision.verdict, key).toBe("sensitive-key-blocked");
      expect(decision.allowed).toBe(false);
    }
  });

  it("blocks secrets, RPC URLs, unknown keys and non-DB keys", () => {
    for (const key of [
      "JUPITER_API_KEY",
      "TELEGRAM_BOT_TOKEN",
      "BOT_API_SECRET",
      "ALERT_WEBHOOK_URL",
      "SOLANA_RPC_FALLBACK_URL",
      "AGENT_HTTP_PORT",
      "CONFIG_HOT_RELOAD_ENABLED",
      "TOTALLY_UNKNOWN_KEY",
      "",
    ]) {
      expect(classifyCompanionConfigKey(key), key).toBe("blocked-sensitive");
    }
  });

  it("classifies ordinary DB-settable tuning keys as safe (trim + case insensitive)", () => {
    for (const key of [
      "MAX_OPEN_POSITIONS",
      "CONFIDENCE_THRESHOLD",
      "TRAILING_STOP_PCT",
      "MAX_POSITIONS_PER_TOKEN",
      " max_open_positions ",
    ]) {
      expect(classifyCompanionConfigKey(key), key).toBe("safe-hot-reloadable");
    }
  });

  it("denies a blocked key even when the chat is allowlisted and confirmed", async () => {
    const decision = await authorizeCompanionCommandKernel(
      baseRequest({
        command: "config-set",
        mutationsEnabled: true,
        configKey: "WALLET_PRIVATE_KEY",
        confirmed: true,
      }),
    );
    expect(decision.verdict).toBe("sensitive-key-blocked");
  });

  it("ignores the config key for non-config-set commands", async () => {
    const decision = await authorizeCompanionCommandKernel(
      baseRequest({ command: "propose", mutationsEnabled: true, configKey: "WALLET_PRIVATE_KEY" }),
    );
    expect(decision.verdict).toBe("allowed-mutation");
  });
});

describe("companion command guard: confirmation and expiry", () => {
  it("requires a confirmation for approve/reject/close when fresh and unconfirmed", async () => {
    for (const command of COMPANION_APPROVAL_COMMANDS) {
      const decision = await authorizeCompanionCommandKernel(
        baseRequest({ command, mutationsEnabled: true, confirmed: false }),
      );
      expect(decision.verdict, command).toBe("confirmation-required");
      expect(decision.requiresConfirmation).toBe(true);
      expect(decision.allowed).toBe(false);
    }
  });

  it("allows a confirmed, fresh approval", async () => {
    for (const command of COMPANION_APPROVAL_COMMANDS) {
      const decision = await authorizeCompanionCommandKernel(
        baseRequest({ command, mutationsEnabled: true, confirmed: true }),
      );
      expect(decision.verdict, command).toBe("allowed-mutation");
    }
  });

  it("denies an expired confirmation even when confirmed", async () => {
    for (const command of COMPANION_APPROVAL_COMMANDS) {
      for (const expiry of [
        { nowMs: EXPIRES + 1, expiresAtMs: EXPIRES, ttlMs: TTL },
        { nowMs: NOW, expiresAtMs: EXPIRES, ttlMs: 0 },
        { nowMs: NOW, expiresAtMs: EXPIRES, ttlMs: -1 },
      ]) {
        const decision = await authorizeCompanionCommandKernel(
          baseRequest({ command, mutationsEnabled: true, confirmed: true, ...expiry }),
        );
        expect(decision.verdict, `${command} ${JSON.stringify(expiry)}`).toBe(
          "confirmation-expired",
        );
        expect(decision.allowed).toBe(false);
      }
    }
  });

  it("keeps a deadline exactly at now fresh", async () => {
    const decision = await authorizeCompanionCommandKernel(
      baseRequest({
        command: "approve",
        mutationsEnabled: true,
        confirmed: true,
        nowMs: EXPIRES,
        expiresAtMs: EXPIRES,
      }),
    );
    expect(decision.verdict).toBe("allowed-mutation");
  });

  it("fails closed as expired when the confirmation clock fields are missing", async () => {
    const decision = await authorizeCompanionCommandKernel({
      chatId: ALLOWED_CHAT,
      allowlistedChatIds: [ALLOWED_CHAT],
      command: "approve",
      mutationsEnabled: true,
      confirmed: true,
      nowMs: NOW,
    });
    expect(decision.verdict).toBe("confirmation-expired");
  });

  it("does not require a confirmation for non-approval mutations", async () => {
    const decision = await authorizeCompanionCommandKernel(
      baseRequest({ command: "pause", mutationsEnabled: true, confirmed: false }),
    );
    expect(decision.verdict).toBe("allowed-mutation");
  });
});

describe("companion command guard: command table", () => {
  it("lists every command code in COMPANION_COMMANDS", () => {
    expect([...COMPANION_COMMANDS].sort()).toEqual(Object.keys(COMPANION_COMMAND_CODES).sort());
  });

  it("round-trips every command code and name", () => {
    for (const command of ALL_COMMANDS) {
      const code = companionCommandCode(command);
      expect(code).toBe(COMPANION_COMMAND_CODES[command]);
      expect(companionCommandName(code)).toBe(command);
    }
    expect(companionCommandCode("frobnicate")).toBe(0);
    expect(companionCommandName(0)).toBeNull();
    expect(companionCommandName(16)).toBeNull();
  });

  it("denies unknown command codes without falling through to a read", () => {
    for (const commandCode of [0, 16, 99, -1, 1.5, Number.NaN]) {
      const decision = evaluateCompanionCommandGuard({
        chatAllowlisted: true,
        commandCode,
        mutationsEnabled: true,
        sensitiveKey: false,
        confirmed: true,
        nowMs: NOW,
        expiresAtMs: EXPIRES,
        ttlMs: TTL,
      });
      expect(decision.verdict, String(commandCode)).toBe("unknown-command");
      expect(decision.commandClass).toBeNull();
    }
  });

  it("keeps command codes 1..8 read and 9..15 mutation", () => {
    for (let code = 1; code <= 15; code += 1) {
      const decision = evaluateCompanionCommandGuard({
        chatAllowlisted: true,
        commandCode: code,
        mutationsEnabled: false,
        sensitiveKey: false,
        confirmed: false,
        nowMs: NOW,
        expiresAtMs: EXPIRES,
        ttlMs: TTL,
      });
      expect(decision.commandClass, String(code)).toBe(code <= 8 ? "read" : "mutation");
    }
  });

  it("pins every verdict code", () => {
    expect(COMPANION_GUARD_VERDICT_CODES).toEqual({
      "allowed-read": 0,
      "allowed-mutation": 1,
      "confirmation-required": 2,
      "unallowlisted-chat": 3,
      "mutations-disabled": 4,
      "sensitive-key-blocked": 5,
      "confirmation-expired": 6,
      "unknown-command": 7,
    });
  });
});

describe("companion guard Blood primary", () => {
  it("fails closed to a denied command when the Blood worker is unavailable", async () => {
    const worker = new BloodKernelWorker({ binary: null });
    const decision = await authorizeCompanionCommandKernel(baseRequest(), { worker, env: {} });
    expect(decision.verdict).toBe("unknown-command");
    expect(decision.code).toBe(COMPANION_GUARD_VERDICT_CODES["unknown-command"]);
    expect(decision.allowed).toBe(false);
    expect(decision.requiresConfirmation).toBe(false);
  });
});

describe("companion guard fixture parity", () => {
  it("re-derives every fixture row from the frozen oracle", () => {
    const text = readFileSync(
      join(ROOT, "native/blood/fixtures/companion-guard-cases.json"),
      "utf8",
    );
    expect(companionGuard.checkFixture(text)).toEqual([]);
  });
});

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A stand-in Blood binary: logs the subcommand, copies the payload, writes a fixed frame. */
function fakeBloodBinary(frameText: string) {
  const dir = tempDir("companion-card-blood-");
  const bin = join(dir, "prism-blood-kernels");
  const subcommandLog = join(dir, "subcommand.txt");
  const payloadPath = join(dir, "payload.json");
  const framePath = join(dir, "frame.txt");
  writeFileSync(framePath, frameText);
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s' "$1" > '${subcommandLog}'\ncp "$2" '${payloadPath}'\ncat '${framePath}' > "$3"\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, subcommandLog, payloadPath };
}

function failingBloodBinary(): string {
  const bin = join(tempDir("companion-card-blood-fail-"), "prism-blood-kernels");
  writeFileSync(bin, "#!/bin/sh\nexit 1\n");
  chmodSync(bin, 0o755);
  return bin;
}

const CARD_GOLDEN_DIR = join(ROOT, "native/blood/fixtures");

const PNL = {
  period: "all-time" as const,
  closedPositions: 42,
  winRatePct: 61.9,
  realizedPnlUsd: 123.45,
  realizedPnlPct: 12.35,
  capitalDeployedUsd: 1000,
  feesEarnedUsd: 87.65,
  bestTradeUsd: 42.1,
  worstTradeUsd: -18.2,
};

describe("companion cards: /open", () => {
  it("reports an unknown range state as unknown, never in-range", () => {
    const doc = buildCompanionOpenCard([
      { ...POSITION, pair: "BONK/SOL", lane: "fallen-angel", inRange: null, oorSide: null },
    ]);
    expect(doc.positions[0]?.rangeStatus).toBe("unknown");
  });

  it("computes totals from the integer-cents parts", () => {
    const doc = buildCompanionOpenCard([
      POSITION,
      { ...POSITION, pair: "SOL/USDT", entryUsd: 30.005, unrealizedPnlUsd: 0.01 },
    ]);
    expect(doc.totals.entryUsdCents).toBe(5000 + 3001);
    expect(doc.totals.unrealizedPnlUsdCents).toBe(276 + 1);
    expect(doc.totals.unrealizedPnlBps).toBe(Math.round((277 * 10_000) / 8001));
  });

  it("rejects labels that would break the card frame", () => {
    expect(() =>
      buildCompanionOpenCard([{ ...POSITION, pair: "SOL/USDC\nWALLET_PRIVATE_KEY" }]),
    ).toThrow(/pair label/);
  });
});

describe("companion cards: /pnl", () => {
  it("flattens the pnl document into the wire shape", () => {
    const flat = flattenCompanionCard(
      buildCompanionPnlCard({ ...PNL, period: "30d", privacy: "percent", hideTipHint: true }),
    );
    expect(flat).toMatchObject({
      card: "pnl",
      period: "30d",
      privacy: "percent",
      hide_tip_hint: true,
      positions: [],
      closed_positions: 42,
      win_rate_bps: 6190,
      realized_pnl_cents: 12345,
      realized_pnl_bps: 1235,
      capital_cents: 100000,
      fees_earned_cents: 8765,
      best_trade_cents: 4210,
      worst_trade_cents: -1820,
    });
    expect(flat.totals).toEqual({
      entryUsdCents: 0,
      currentUsdCents: 0,
      feesUsdCents: 0,
      unrealizedPnlUsdCents: 0,
      unrealizedPnlBps: 0,
    });
  });

  it("rejects an out-of-range win rate", () => {
    expect(() => buildCompanionPnlCard({ ...PNL, winRatePct: 100.01 })).toThrow(/winRatePct/);
    expect(() => buildCompanionPnlCard({ ...PNL, winRatePct: -0.01 })).toThrow(/winRatePct/);
  });
});

describe("companion cards: Blood render", () => {
  it("renders through the Blood binary from the flattened wire document", () => {
    const doc = buildCompanionOpenCard([POSITION]);
    const fake = fakeBloodBinary("BLOOD-CARD-FRAME\n");
    const text = renderCompanionCard(doc, { PRISM_BLOOD_BIN: fake.bin });
    expect(text).toBe("BLOOD-CARD-FRAME");
    expect(readFileSync(fake.subcommandLog, "utf8")).toBe("companion-card");
    expect(JSON.parse(readFileSync(fake.payloadPath, "utf8"))).toEqual(flattenCompanionCard(doc));
  });

  it("fails with an actionable message when no Blood binary resolves", () => {
    expect(() =>
      renderCompanionCard(buildCompanionOpenCard([]), {
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      }),
    ).toThrow(
      /prism bot card requires the Blood renderer binary.*reinstall Prism.*lib\/prism-blood-kernels.*PRISM_BLOOD_BIN.*bun run scripts\/blood\/parity\.ts --build.*prism bot card open --json/s,
    );
  });

  it("fails with an actionable message when the Blood binary cannot render", () => {
    expect(() =>
      renderCompanionCard(buildCompanionPnlCard(PNL), { PRISM_BLOOD_BIN: failingBloodBinary() }),
    ).toThrow(
      /prism bot card failed to render with the Blood binary.*reinstall Prism.*bun run scripts\/blood\/parity\.ts --build.*prism bot card open --json/s,
    );
  });
});

describe("companion cards: privacy and secret hygiene", () => {
  function allGoldenCards(): ReadonlyArray<string> {
    return COMPANION_CARD_CASES.map((name) =>
      readFileSync(join(CARD_GOLDEN_DIR, `companion-card-${name}.golden.txt`), "utf8"),
    );
  }

  it("never renders a wallet, RPC URL, secret or filesystem path", () => {
    for (const text of allGoldenCards()) {
      expect(text).not.toMatch(
        /wallet|private[_-]?key|secret|rpc|https?:\/\/|api[_-]?key|\.json|\.env/i,
      );
    }
  });

  it("contains no wallet address or key-shaped blob", () => {
    for (const text of allGoldenCards()) {
      expect(text).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,}/);
    }
  });

  it("ends every card with the Prism footer", () => {
    for (const text of allGoldenCards()) {
      expect(text.trimEnd().endsWith("Powered by Prism")).toBe(true);
    }
  });

  it("keeps a committed golden for every card fixture case", () => {
    expect(COMPANION_CARD_CASES.length).toBeGreaterThan(0);
    for (const name of COMPANION_CARD_CASES) {
      expect(
        readFileSync(join(CARD_GOLDEN_DIR, `companion-card-${name}.golden.txt`), "utf8").length,
      ).toBeGreaterThan(0);
    }
  });
});
