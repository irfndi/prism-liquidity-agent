/**
 * E2E: the harness write path through the real CLI subprocess —
 * propose (file + dry-run + idempotent retry) → proposals list →
 * approve (human boundary) → reject, with JSON envelopes and exit codes.
 * Verifiable artifact: bench/tmp-e2e/cli-proposals-journey.json.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function stripAnsi(text: string): string {
  // oxlint-disable-next-line no-control-regex -- ANSI CSI sequences start with ESC (0x1b); stripping color codes is the point.
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function makeEnv(isolatedHome: string) {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: path.join(isolatedHome, "install"),
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
    // A checkout .env may pin SQLITE_DB_PATH; the sandbox must win so suites stay hermetic.
    SQLITE_DB_PATH: path.join(isolatedHome, "prism.db"),
    AGENT_PROPOSAL_MODE: "supervised",
  })) {
    if (value !== undefined) childEnv[key] = value;
  }
  return childEnv;
}

/** Drop developer-exported keys so a case can establish the unset-input condition. */
function withoutConfigKeys(env: Record<string, string>, keys: ReadonlyArray<string>) {
  const next = { ...env };
  for (const key of keys) delete next[key];
  return next;
}

interface ProposalEnvelopeEntry {
  readonly proposalId?: string;
  readonly status?: string;
  readonly source?: string;
}

interface CliEnvelope {
  readonly ok?: boolean;
  readonly code?: string;
  readonly proposalId?: string;
  readonly status?: string;
  readonly idempotent?: boolean;
  readonly dryRun?: boolean;
  readonly proposals?: ReadonlyArray<ProposalEnvelopeEntry>;
}

interface CliResult {
  readonly exitCode: number;
  readonly envelope: CliEnvelope;
}

function runCli(env: Record<string, string>, args: string[]): CliResult {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const stdout = stripAnsi(decode(result.stdout));
  const lines = stdout.split("\n").filter((l) => l.trim().startsWith("{"));
  const last = lines[lines.length - 1];
  if (last === undefined) {
    throw new Error(
      `no JSON envelope on stdout for ${args.join(" ")}:\n${stdout.slice(-1500)}\nSTDERR:${decode(result.stderr).slice(-1500)}`,
    );
  }
  // SAFETY: envelopes are emitted by our own CLI (`printEnvelope` in cli/proposals.ts); fields are asserted explicitly by each journey step below.
  const envelope = JSON.parse(last) as CliEnvelope;
  return { exitCode: result.exitCode ?? -1, envelope };
}

interface JourneyStep {
  readonly step: string;
  readonly exitCode: number;
  readonly envelope: CliEnvelope;
}

/** Step 7: propose on a second pool, reject the pending row once, refuse the re-reject. */
function runRejectPendingJourney(env: Record<string, string>, isolatedHome: string): JourneyStep[] {
  const steps: JourneyStep[] = [];
  const pool2File = path.join(isolatedHome, "proposal2.json");
  fs.writeFileSync(
    pool2File,
    JSON.stringify({
      action: "ENTER",
      poolAddress: "So11111111111111111111111111111111111111112",
      confidence: 0.7,
      positionSizeUsd: 100,
      reasoning: "e2e rejectable pick",
    }),
  );
  const third = runCli(env, ["propose", "--id", "e2e-prop-3", "--file", pool2File]);
  steps.push({ step: "propose-third-other-pool", ...third });
  expect(third.exitCode).toBe(0);
  expect(third.envelope).toMatchObject({
    ok: true,
    proposalId: "e2e-prop-3",
    status: "enqueued",
  });

  const rejectedPending = runCli(env, ["reject", "e2e-prop-3"]);
  steps.push({ step: "reject-pending-row", ...rejectedPending });
  expect(rejectedPending.exitCode).toBe(0);
  expect(rejectedPending.envelope.ok).toBe(true);

  const reRejected = runCli(env, ["reject", "e2e-prop-3"]);
  steps.push({ step: "re-reject-terminal-row", ...reRejected });
  expect(reRejected.exitCode).toBe(1);
  expect(reRejected.envelope.ok).toBe(false);
  expect(reRejected.envelope.code).toBe("not_pending");

  const listedRejected = runCli(env, ["proposals", "--status", "rejected"]);
  steps.push({ step: "list-rejected", ...listedRejected });
  expect(listedRejected.exitCode).toBe(0);
  const rejectedRows = listedRejected.envelope.proposals ?? [];
  expect(rejectedRows).toHaveLength(1);
  expect(rejectedRows[0]?.proposalId).toBe("e2e-prop-3");
  expect(rejectedRows[0]?.status).toBe("rejected");
  return steps;
}

function runCliText(env: Record<string, string>, args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    output: stripAnsi(decode(result.stdout) + decode(result.stderr)),
  };
}

describe("prism propose/approve CLI end-to-end", () => {
  it("propose → list → approve → reject journey with envelopes + exit codes", async () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-cli-prop-"));
    fs.mkdirSync(path.join(isolatedHome, "install"), { recursive: true });
    const env = makeEnv(isolatedHome);
    const journey: Array<{ step: string; exitCode: number; envelope: CliEnvelope }> = [];

    const proposalFile = path.join(isolatedHome, "proposal.json");
    fs.writeFileSync(
      proposalFile,
      JSON.stringify({
        action: "ENTER",
        poolAddress: POOL,
        confidence: 0.85,
        positionSizeUsd: 250,
        reasoning: "e2e scanner pick",
      }),
    );

    // 0. Config CLI journey: System One + proposal-mode knobs persist via the
    // DB sidecar allowlist; secrets and invalid enum values are refused.
    const setTtl = runCliText(env, ["config", "set", "SYSTEMONE_CACHE_TTL_MS", "60000"]);
    expect(setTtl.exitCode).toBe(0);
    expect(setTtl.output).toContain("Set SYSTEMONE_CACHE_TTL_MS=60000 in DB.");
    const provenance = runCliText(env, [
      "config",
      "show",
      "--sources",
      "--json",
      "--key",
      "SYSTEMONE_CACHE_TTL_MS",
    ]);
    expect(provenance.exitCode).toBe(0);
    // SAFETY: `config show --json` emits one JSON object on stdout; the slice
    // starts at its opening brace and the shape below is the documented render.
    const parsedProvenance = JSON.parse(
      provenance.output.slice(provenance.output.indexOf("{")),
    ) as {
      SYSTEMONE_CACHE_TTL_MS?: { provenance?: { db?: string | null; resolved?: string } };
    };
    expect(parsedProvenance.SYSTEMONE_CACHE_TTL_MS?.provenance?.db).toBe("60000");
    expect(parsedProvenance.SYSTEMONE_CACHE_TTL_MS?.provenance?.resolved).toBe("db");
    const usageErr = runCliText(env, ["approve"]);
    expect(usageErr.exitCode).toBe(1);
    expect(usageErr.output).toContain('"code":"usage"');
    const setBadMode = runCliText(env, ["config", "set", "AGENT_PROPOSAL_MODE", "veto"]);
    expect(setBadMode.exitCode).toBe(1);
    expect(setBadMode.output).toContain("one of: autonomous, supervised");
    const setSecret = runCliText(env, ["config", "set", "CLOUDFLARE_API_TOKEN", "nope"]);
    expect(setSecret.exitCode).toBe(1);
    expect(setSecret.output).toContain(
      "CLOUDFLARE_API_TOKEN is a known config key but is not DB-settable",
    );
    const doctor = runCliText(env, ["doctor", "--skip-network", "--json"]);
    expect(doctor.output).toContain("system-one");
    journey.push({
      step: "config-set-systemone",
      exitCode: setTtl.exitCode,
      envelope: { ok: setTtl.exitCode === 0 },
    });

    // 1. Dry-run validates without enqueueing.
    const dry = runCli(env, ["propose", "--file", proposalFile, "--dry-run", "--id", "e2e-prop-1"]);
    journey.push({ step: "dry-run", ...dry });
    expect(dry.exitCode).toBe(0);
    expect(dry.envelope.ok).toBe(true);
    expect(dry.envelope.dryRun).toBe(true);

    const listedAfterDry = runCli(env, ["proposals"]);
    expect(listedAfterDry.exitCode).toBe(0);
    expect(listedAfterDry.envelope.proposals).toEqual([]);

    // 2. Real enqueue.
    const proposed = runCli(env, ["propose", "--file", proposalFile, "--id", "e2e-prop-1"]);
    journey.push({ step: "propose", ...proposed });
    expect(proposed.exitCode).toBe(0);
    expect(proposed.envelope).toMatchObject({
      ok: true,
      proposalId: "e2e-prop-1",
      status: "enqueued",
    });

    // 3. Idempotent retry with the same client id.
    const retry = runCli(env, ["propose", "--file", proposalFile, "--id", "e2e-prop-1"]);
    journey.push({ step: "propose-retry", ...retry });
    expect(retry.exitCode).toBe(0);
    expect(retry.envelope.idempotent).toBe(true);

    // 4. Invalid proposal fails closed with a machine code.
    const badFile = path.join(isolatedHome, "bad.json");
    fs.writeFileSync(
      badFile,
      JSON.stringify({ action: "BUY", poolAddress: POOL, confidence: 0.5 }),
    );
    const bad = runCli(env, ["propose", "--file", badFile]);
    journey.push({ step: "propose-invalid", ...bad });
    expect(bad.exitCode).toBe(1);
    expect(bad.envelope.ok).toBe(false);
    expect(bad.envelope.code).toBe("invalid_proposal");

    // 5. Approve (human boundary) then re-approve fails not_pending.
    const approved = runCli(env, ["approve", "e2e-prop-1"]);
    journey.push({ step: "approve", ...approved });
    expect(approved.exitCode).toBe(0);
    expect(approved.envelope.ok).toBe(true);

    const reapprove = runCli(env, ["approve", "e2e-prop-1"]);
    journey.push({ step: "reapprove", ...reapprove });
    expect(reapprove.exitCode).toBe(1);
    expect(reapprove.envelope.ok).toBe(false);

    // 6. A second pending proposal can be rejected.
    const second = runCli(env, ["propose", "--id", "e2e-prop-2", "--file", proposalFile]);
    // approved_exists: pool already has an approved row, so enqueue rejects.
    journey.push({ step: "propose-second-same-pool", ...second });
    expect(second.exitCode).toBe(1);
    expect(second.envelope.code).toBe("approved_exists");

    const listed = runCli(env, ["proposals", "--status", "approved"]);
    journey.push({ step: "list-approved", ...listed });
    expect(listed.exitCode).toBe(0);
    const proposals = listed.envelope.proposals ?? [];
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.proposalId).toBe("e2e-prop-1");
    expect(proposals[0]?.status).toBe("approved");
    expect(proposals[0]?.source).toBe("cli");

    const rejected = runCli(env, ["reject", "e2e-prop-1"]);
    journey.push({ step: "reject-approved-row", ...rejected });
    // Approved rows are not pending: reject refuses with not_pending.
    expect(rejected.exitCode).toBe(1);

    // 7. A pending proposal on another pool rejects cleanly (and only once).
    journey.push(...runRejectPendingJourney(env, isolatedHome));

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    const artifact = path.join(ARTIFACT_DIR, "cli-proposals-journey.json");
    fs.writeFileSync(artifact, JSON.stringify(journey, null, 2));
    expect(fs.existsSync(artifact)).toBe(true);
  }, 120_000);

  it("attributes capital-tier defaults and redacts secrets in config show --sources", () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-cli-show-"));
    fs.mkdirSync(path.join(isolatedHome, "install"), { recursive: true });
    const env = makeEnv(isolatedHome);

    // Tier provenance: an unset sizing key is attributed to the opted-in tier.
    const tierShow = runCliText(
      { ...withoutConfigKeys(env, ["MAX_ENTRY_SIZE_USD"]), CAPITAL_TIER: "micro" },
      ["config", "show", "--sources", "--json", "--key", "MAX_ENTRY_SIZE_USD"],
    );
    expect(tierShow.exitCode).toBe(0);
    // SAFETY: `config show --json` emits one JSON object on stdout; the slice
    // starts at its opening brace and the shape below is the documented render.
    const parsedTier = JSON.parse(tierShow.output.slice(tierShow.output.indexOf("{"))) as {
      MAX_ENTRY_SIZE_USD?: {
        value?: string | null;
        provenance?: { tier?: string | null; resolved?: string };
      };
    };
    expect(parsedTier.MAX_ENTRY_SIZE_USD?.value).toBe("25");
    expect(parsedTier.MAX_ENTRY_SIZE_USD?.provenance?.tier).toBe("25");
    expect(parsedTier.MAX_ENTRY_SIZE_USD?.provenance?.resolved).toBe("tier");

    // Empty string is "unset" (runtime parity): auto + empty portfolio uses the
    // $10,000 fallback and selects the large tier (500), not micro.
    const emptyPortfolioShow = runCliText(
      {
        ...withoutConfigKeys(env, ["MAX_ENTRY_SIZE_USD", "PAPER_PORTFOLIO_USD", "PAPER_TRADING"]),
        CAPITAL_TIER: "auto",
        PAPER_PORTFOLIO_USD: "",
      },
      ["config", "show", "--sources", "--json", "--key", "MAX_ENTRY_SIZE_USD"],
    );
    expect(emptyPortfolioShow.exitCode).toBe(0);
    // SAFETY: `config show --json` emits one JSON object on stdout; the slice
    // starts at its opening brace and the shape below is the documented render.
    const parsedEmpty = JSON.parse(
      emptyPortfolioShow.output.slice(emptyPortfolioShow.output.indexOf("{")),
    ) as { MAX_ENTRY_SIZE_USD?: { value?: string | null } };
    expect(parsedEmpty.MAX_ENTRY_SIZE_USD?.value).toBe("500");

    // The full row universe includes tier-supplied sizing keys.
    const fullShow = runCliText(
      { ...withoutConfigKeys(env, ["MAX_ENTRY_SIZE_USD"]), CAPITAL_TIER: "micro" },
      ["config", "show", "--sources", "--json"],
    );
    expect(fullShow.exitCode).toBe(0);
    // SAFETY: `config show --json` emits one JSON object keyed by env key.
    const parsedFull = JSON.parse(fullShow.output.slice(fullShow.output.indexOf("{"))) as Record<
      string,
      { value?: string | null } | undefined
    >;
    expect(parsedFull["MAX_ENTRY_SIZE_USD"]?.value).toBe("25");

    // Secrets never reach stdout, even with per-layer provenance.
    const secretEnv = {
      ...env,
      HELIUS_API_KEY: "helius-secret-value-123",
      SOLANA_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=querySecret456",
    };
    const secretShow = runCliText(secretEnv, [
      "config",
      "show",
      "--sources",
      "--json",
      "--key",
      "HELIUS_API_KEY",
    ]);
    expect(secretShow.exitCode).toBe(0);
    expect(secretShow.output).not.toContain("helius-secret-value-123");
    expect(secretShow.output).toContain('"resolved": "env"');
    const rpcShow = runCliText(secretEnv, [
      "config",
      "show",
      "--sources",
      "--json",
      "--key",
      "SOLANA_RPC_URL",
    ]);
    expect(rpcShow.exitCode).toBe(0);
    expect(rpcShow.output).not.toContain("querySecret456");
  }, 120_000);
});

describe("prism doctor Blood render fallback", () => {
  it("keeps the completed doctor report available as JSON when the Blood render fails", () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-cli-doctor-"));
    try {
      const env = {
        ...makeEnv(isolatedHome),
        PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels",
      };
      const result = runCliText(env, ["doctor", "--skip-network"]);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("prism doctor requires the Blood renderer binary");
      // SAFETY: `doctor --json` emits one JSON object on stdout; assert its shape below.
      const report = JSON.parse(
        result.output.slice(result.output.indexOf("{"), result.output.lastIndexOf("}") + 1),
      ) as { version?: string; checks?: ReadonlyArray<{ name?: string }> };
      expect(report.version).toBeTruthy();
      expect(report.checks?.some((check) => check.name === "system-one")).toBe(true);
    } finally {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  }, 60_000);
});
