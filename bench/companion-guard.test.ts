import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  COMPANION_APPROVAL_COMMANDS,
  COMPANION_COMMANDS,
  COMPANION_COMMAND_CODES,
  COMPANION_GUARD_VERDICT_CODES,
  COMPANION_HARD_BLOCKED_CONFIG_KEYS,
  authorizeCompanionCommand,
  classifyCompanionConfigKey,
  companionCommandCode,
  companionCommandName,
  evaluateCompanionCommandGuard,
  type CompanionCommand,
  type CompanionCommandRequest,
} from "../engine/companion-guard.js";
import {
  buildCompanionOpenCard,
  buildCompanionPnlCard,
  renderCompanionCard,
  type CompanionOpenCardPositionInput,
} from "../engine/companion-cards.js";
import { companionGuard } from "../scripts/blood/parity-companion-guard.js";
import {
  COMPANION_CARD_CASES,
  companionCardGoldenDiffs,
} from "../scripts/blood/parity-companion-card.js";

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
  it("denies every command for an unallowlisted chat, including reads", () => {
    for (const command of ALL_COMMANDS) {
      const decision = authorizeCompanionCommand(
        baseRequest({ chatId: "999999", command, mutationsEnabled: true, confirmed: true }),
      );
      expect(decision.verdict, command).toBe("unallowlisted-chat");
      expect(decision.code).toBe(COMPANION_GUARD_VERDICT_CODES["unallowlisted-chat"]);
      expect(decision.allowed).toBe(false);
    }
  });

  it("never treats an empty or whitespace chat id as allowlisted", () => {
    for (const chatId of ["", "   "]) {
      const decision = authorizeCompanionCommand(
        baseRequest({ chatId, allowlistedChatIds: ["", "   "] }),
      );
      expect(decision.verdict, JSON.stringify(chatId)).toBe("unallowlisted-chat");
    }
  });

  it("requires an exact allowlist match (no prefix match)", () => {
    expect(authorizeCompanionCommand(baseRequest({ chatId: "4242420" })).verdict).toBe(
      "unallowlisted-chat",
    );
    expect(authorizeCompanionCommand(baseRequest({ chatId: "1001" })).verdict).toBe("allowed-read");
  });
});

describe("companion command guard: read-only default", () => {
  it("allows every read command for an allowlisted chat", () => {
    for (const command of READ_COMMANDS) {
      const decision = authorizeCompanionCommand(baseRequest({ command }));
      expect(decision.verdict, command).toBe("allowed-read");
      expect(decision.commandClass).toBe("read");
      expect(decision.allowed).toBe(true);
      expect(decision.requiresConfirmation).toBe(false);
    }
  });

  it("denies every mutation command while mutations are disabled", () => {
    for (const command of MUTATION_COMMANDS) {
      const decision = authorizeCompanionCommand(
        baseRequest({ command, mutationsEnabled: false, confirmed: true }),
      );
      expect(decision.verdict, command).toBe("mutations-disabled");
      expect(decision.commandClass).toBe("mutation");
      expect(decision.allowed).toBe(false);
    }
  });

  it("allows non-approval mutations once mutations are enabled", () => {
    for (const command of ["propose", "pause", "resume"] as const) {
      const decision = authorizeCompanionCommand(baseRequest({ command, mutationsEnabled: true }));
      expect(decision.verdict, command).toBe("allowed-mutation");
    }
    const safeConfig = authorizeCompanionCommand(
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
  it("classifies the named hard-blocked keys as blocked even with mutations enabled", () => {
    for (const key of COMPANION_HARD_BLOCKED_CONFIG_KEYS) {
      expect(classifyCompanionConfigKey(key), key).toBe("blocked-sensitive");
      const decision = authorizeCompanionCommand(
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

  it("denies a blocked key even when the chat is allowlisted and confirmed", () => {
    const decision = authorizeCompanionCommand(
      baseRequest({
        command: "config-set",
        mutationsEnabled: true,
        configKey: "WALLET_PRIVATE_KEY",
        confirmed: true,
      }),
    );
    expect(decision.verdict).toBe("sensitive-key-blocked");
  });

  it("ignores the config key for non-config-set commands", () => {
    const decision = authorizeCompanionCommand(
      baseRequest({ command: "propose", mutationsEnabled: true, configKey: "WALLET_PRIVATE_KEY" }),
    );
    expect(decision.verdict).toBe("allowed-mutation");
  });
});

describe("companion command guard: confirmation and expiry", () => {
  it("requires a confirmation for approve/reject/close when fresh and unconfirmed", () => {
    for (const command of COMPANION_APPROVAL_COMMANDS) {
      const decision = authorizeCompanionCommand(
        baseRequest({ command, mutationsEnabled: true, confirmed: false }),
      );
      expect(decision.verdict, command).toBe("confirmation-required");
      expect(decision.requiresConfirmation).toBe(true);
      expect(decision.allowed).toBe(false);
    }
  });

  it("allows a confirmed, fresh approval", () => {
    for (const command of COMPANION_APPROVAL_COMMANDS) {
      const decision = authorizeCompanionCommand(
        baseRequest({ command, mutationsEnabled: true, confirmed: true }),
      );
      expect(decision.verdict, command).toBe("allowed-mutation");
    }
  });

  it("denies an expired confirmation even when confirmed", () => {
    for (const command of COMPANION_APPROVAL_COMMANDS) {
      for (const expiry of [
        { nowMs: EXPIRES + 1, expiresAtMs: EXPIRES, ttlMs: TTL },
        { nowMs: NOW, expiresAtMs: EXPIRES, ttlMs: 0 },
        { nowMs: NOW, expiresAtMs: EXPIRES, ttlMs: -1 },
      ]) {
        const decision = authorizeCompanionCommand(
          baseRequest({ command, mutationsEnabled: true, confirmed: true, ...expiry }),
        );
        expect(decision.verdict, `${command} ${JSON.stringify(expiry)}`).toBe(
          "confirmation-expired",
        );
        expect(decision.allowed).toBe(false);
      }
    }
  });

  it("keeps a deadline exactly at now fresh", () => {
    const decision = authorizeCompanionCommand(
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

  it("fails closed as expired when the confirmation clock fields are missing", () => {
    const decision = authorizeCompanionCommand({
      chatId: ALLOWED_CHAT,
      allowlistedChatIds: [ALLOWED_CHAT],
      command: "approve",
      mutationsEnabled: true,
      confirmed: true,
      nowMs: NOW,
    });
    expect(decision.verdict).toBe("confirmation-expired");
  });

  it("does not require a confirmation for non-approval mutations", () => {
    const decision = authorizeCompanionCommand(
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

describe("companion guard fixture parity", () => {
  it("re-derives every fixture row from the TS oracle", () => {
    const text = readFileSync(
      join(ROOT, "native/blood/fixtures/companion-guard-cases.json"),
      "utf8",
    );
    expect(companionGuard.checkFixture(text)).toEqual([]);
  });
});

describe("companion cards: /open", () => {
  it("renders the deterministic open-position card", () => {
    const doc = buildCompanionOpenCard([
      POSITION,
      {
        pair: "JUP/SOL",
        lane: "hot-window",
        inRange: false,
        oorSide: "below",
        entryUsd: 25,
        currentUsd: 22.1,
        feesUsd: 0.75,
        unrealizedPnlUsd: -2.9,
        unrealizedPnlPct: -11.6,
        ageMinutes: 45,
      },
    ]);
    expect(renderCompanionCard(doc)).toBe(
      [
        "PRISM · OPEN POSITIONS",
        "2 open · uPnL -$0.14 (-0.19%)",
        "----------------------------------------",
        "SOL/USDC · NORMAL · IN RANGE",
        "entry $50.00 -> now $52.34 (+5.52%)",
        "fees $0.42 · uPnL +$2.76 (+5.52%) · 3h 12m",
        "----------------------------------------",
        "JUP/SOL · HOT-WINDOW · BELOW RANGE",
        "entry $25.00 -> now $22.10 (-11.60%)",
        "fees $0.75 · uPnL -$2.90 (-11.60%) · 45m",
        "----------------------------------------",
        "TOTAL entry $75.00 -> now $74.44",
        "fees $1.17 · uPnL -$0.14 (-0.19%)",
        "Powered by Prism",
      ].join("\n"),
    );
  });

  it("reports an unknown range as RANGE UNKNOWN, never in-range", () => {
    const doc = buildCompanionOpenCard([
      { ...POSITION, pair: "BONK/SOL", lane: "fallen-angel", inRange: null, oorSide: null },
    ]);
    const text = renderCompanionCard(doc);
    expect(text).toContain("BONK/SOL · FALLEN-ANGEL · RANGE UNKNOWN");
    expect(text).not.toContain("IN RANGE");
  });

  it("renders an honest empty state", () => {
    expect(renderCompanionCard(buildCompanionOpenCard([]))).toBe(
      ["PRISM · OPEN POSITIONS", "no open positions", "Powered by Prism"].join("\n"),
    );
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

  it("formats ages compactly", () => {
    for (const [minutes, label] of [
      [0, "0m"],
      [59, "59m"],
      [60, "1h"],
      [192, "3h 12m"],
      [1440, "1d"],
      [1500, "1d 1h"],
      [2880, "2d"],
    ] as const) {
      const text = renderCompanionCard(
        buildCompanionOpenCard([{ ...POSITION, ageMinutes: minutes }]),
      );
      expect(text, String(minutes)).toContain(`· ${label}`);
    }
  });

  it("rejects labels that would break the card frame", () => {
    expect(() =>
      buildCompanionOpenCard([{ ...POSITION, pair: "SOL/USDC\nWALLET_PRIVATE_KEY" }]),
    ).toThrow(/pair label/);
  });
});

describe("companion cards: /pnl", () => {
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

  it("renders the shareable USD card with the tip hint", () => {
    expect(renderCompanionCard(buildCompanionPnlCard(PNL))).toBe(
      [
        "PRISM · PNL CARD · ALL TIME",
        "closed 42 · win rate 61.9%",
        "realized +$123.45 (+12.35%)",
        "capital $1000.00 · fees $87.65",
        "best +$42.10 · worst -$18.20",
        "----------------------------------------",
        "tips: optional · ask the operator for the address",
        "Powered by Prism",
      ].join("\n"),
    );
  });

  it("hides every USD figure in percent privacy mode", () => {
    const text = renderCompanionCard(
      buildCompanionPnlCard({ ...PNL, privacy: "percent", period: "30d" }),
    );
    expect(text).toBe(
      [
        "PRISM · PNL CARD · 30D",
        "closed 42 · win rate 61.9%",
        "realized +12.35%",
        "fees -- · best -- · worst --",
        "----------------------------------------",
        "tips: optional · ask the operator for the address",
        "Powered by Prism",
      ].join("\n"),
    );
    expect(text).not.toContain("$");
    expect(text).not.toContain("1000");
  });

  it("hides the voluntary tip hint when asked", () => {
    const text = renderCompanionCard(buildCompanionPnlCard({ ...PNL, hideTipHint: true }));
    expect(text).not.toContain("tips:");
    expect(text).toContain("Powered by Prism");
  });

  it("renders an honest empty state and suppresses the tip hint there", () => {
    expect(
      renderCompanionCard(
        buildCompanionPnlCard({
          ...PNL,
          period: "90d",
          closedPositions: 0,
          winRatePct: 0,
        }),
      ),
    ).toBe(["PRISM · PNL CARD · 90D", "no closed trades yet", "Powered by Prism"].join("\n"));
  });

  it("carries no sign on a zero figure", () => {
    const text = renderCompanionCard(
      buildCompanionPnlCard({
        ...PNL,
        closedPositions: 3,
        winRatePct: 0,
        realizedPnlUsd: 0,
        realizedPnlPct: 0,
        capitalDeployedUsd: 0,
        feesEarnedUsd: 0,
        bestTradeUsd: 0,
        worstTradeUsd: 0,
      }),
    );
    expect(text).toContain("realized $0.00 (0.00%)");
    expect(text).toContain("best $0.00 · worst $0.00");
  });

  it("rejects an out-of-range win rate", () => {
    expect(() => buildCompanionPnlCard({ ...PNL, winRatePct: 100.01 })).toThrow(/winRatePct/);
    expect(() => buildCompanionPnlCard({ ...PNL, winRatePct: -0.01 })).toThrow(/winRatePct/);
  });

  it("is deterministic across repeated renders", () => {
    const doc = buildCompanionPnlCard(PNL);
    expect(renderCompanionCard(doc)).toBe(renderCompanionCard(doc));
  });
});

describe("companion cards: privacy and secret hygiene", () => {
  function allRenderedCards(): ReadonlyArray<string> {
    const open = buildCompanionOpenCard([POSITION]);
    const pnl = buildCompanionPnlCard({
      period: "7d",
      closedPositions: 5,
      winRatePct: 60,
      realizedPnlUsd: 12.34,
      realizedPnlPct: 2.05,
      capitalDeployedUsd: 601.95,
      feesEarnedUsd: 3.2,
      bestTradeUsd: 8.1,
      worstTradeUsd: -4.2,
    });
    return [renderCompanionCard(open), renderCompanionCard(pnl)];
  }

  it("never renders a wallet, RPC URL, secret or filesystem path", () => {
    for (const text of allRenderedCards()) {
      expect(text).not.toMatch(
        /wallet|private[_-]?key|secret|rpc|https?:\/\/|api[_-]?key|\.json|\.env/i,
      );
    }
  });

  it("contains no wallet address or key-shaped blob", () => {
    for (const text of allRenderedCards()) {
      expect(text).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,}/);
    }
  });

  it("ends every card with the Prism footer", () => {
    for (const text of allRenderedCards()) {
      expect(text.endsWith("Powered by Prism")).toBe(true);
    }
  });

  it("keeps every committed card golden in sync with the TS renderer", () => {
    expect(COMPANION_CARD_CASES.length).toBeGreaterThan(0);
    expect(companionCardGoldenDiffs()).toEqual([]);
  });
});
