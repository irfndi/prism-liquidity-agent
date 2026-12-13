import { Command } from "commander";
import fs from "fs";
import { requireRegistered, type PrismCredentials } from "./api.js";
import { acquireLock, releaseLock, LOCKFILE_PATH } from "./lockfile.js";
import { reportDevStartTelemetry } from "./dev-telemetry.js";
import { getPrismEnvPath } from "../engine/paths.js";
import { loadKeystoreSecretKeyBase58 } from "../engine/wallet-keystore.js";
import bs58 from "bs58";

/**
 * Hard preflight: live mode without a decodable wallet fails EVERY
 * execution inside the loop (including EXITs — a walletless live agent
 * cannot de-risk). Refuse to start with the exact remediation instead.
 * Blank WALLET_PRIVATE_KEY counts as absent (keystore fallback, matching
 * the engine loader).
 */
function hasDecodableWallet(candidate: string | null): boolean {
  if (!candidate) return false;
  try {
    const bytes = bs58.decode(candidate);
    return bytes.length === 32 || bytes.length === 64;
  } catch {
    return false;
  }
}

function requireLiveWallet(): void {
  const paperRaw = (process.env.PAPER_TRADING ?? "").trim().toLowerCase();
  const live = paperRaw === "false" || paperRaw === "0" || paperRaw === "no";
  if (!live) return;
  const candidate = (process.env.WALLET_PRIVATE_KEY ?? "").trim() || loadKeystoreSecretKeyBase58();
  if (hasDecodableWallet(candidate)) return;
  console.error(
    "Error: PAPER_TRADING=false but no usable wallet is configured.\n" +
      "  prism wallet generate            # new wallet (prints pubkey; key stored 0600)\n" +
      "  prism wallet import --file <kp>  # existing keypair file\n" +
      "  prism wallet show && prism doctor\n" +
      "Or stay in paper: PAPER_TRADING=true prism dev",
  );
  process.exit(1);
}

/**
 * AX preflight (warn-only): name the three zero-pool/no-RPC traps before the
 * engine starts looping silently (postinstall .env has no RPC keys; a fresh
 * `prism dev` without setup scans nothing forever).
 */
function preflightWarnings(): void {
  const envPath = getPrismEnvPath();
  if (!fs.existsSync(envPath)) {
    console.warn(
      `⚠️  No config file at ${envPath} — run 'prism setup' first (engine will use defaults: paper trading on the public RPC with no pool source).`,
    );
    return;
  }
  const hasRpc =
    (process.env.SOLANA_RPC_URL ?? "").trim() !== "" ||
    (process.env.HELIUS_API_KEY ?? "").trim() !== "";
  if (!hasRpc) {
    console.warn(
      "⚠️  No SOLANA_RPC_URL or HELIUS_API_KEY configured — engine falls back to the public RPC (rate-limited). Run 'prism setup --non-interactive --rpc-url=<URL>' to fix.",
    );
  }
  const hasPoolSource =
    (process.env.WATCHLIST_POOLS ?? "").trim() !== "" ||
    process.env.MARKET_SCAN_ENABLED === "true" ||
    process.env.ENABLE_POOL_DISCOVERY === "true";
  if (!hasPoolSource) {
    console.warn(
      "⚠️  No pool source configured (WATCHLIST_POOLS empty, MARKET_SCAN_ENABLED and ENABLE_POOL_DISCOVERY off) — the engine will scan zero pools. Run 'prism setup' or set MARKET_SCAN_ENABLED=true.",
    );
  }
}

interface DevCommandOptions {
  exitLive: boolean;
}

export const devCommand = new Command("dev")
  .description("Start the trading agent")
  .option(
    "--exit-live",
    "Execute live on-chain EXIT transactions even in paper mode (requires wallet — sends real transactions)",
    false,
  )
  .action(async (options: DevCommandOptions) => {
    requireLiveWallet();
    let creds: PrismCredentials | null = null;
    try {
      creds = await requireRegistered(true);
    } catch (err) {
      console.warn(
        `Continuing without a Prism account (${err instanceof Error ? err.message : String(err)}). Cloud features stay disabled; dev continues locally.`,
      );
    }

    await reportDevStartTelemetry(creds?.userId ?? "local");

    const lock = acquireLock();
    if (!lock.acquired) {
      console.error(
        `prism dev is already running (PID ${lock.pid}). Run 'kill ${lock.pid}' or remove ${LOCKFILE_PATH} to force.`,
      );
      process.exit(1);
    }

    if (options.exitLive) {
      console.warn(
        "⚠️  PAPER_MODE_EXIT_LIVE enabled — paper mode will execute live transactions for EXIT",
      );
      process.env.PAPER_MODE_EXIT_LIVE = "true";
    } else {
      // Do not let an ambient PAPER_MODE_EXIT_LIVE silently enable live on-chain
      // EXITs in paper mode; the explicit --exit-live flag is the only opt-in.
      delete process.env.PAPER_MODE_EXIT_LIVE;
    }
    process.env.PRISM_ALLOW_DIRECT = "true";

    function cleanup(code?: number): void {
      releaseLock();
      if (code !== undefined) {
        process.exit(code);
      }
    }

    let cleanedUp = false;
    const doCleanup = (code?: number): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      cleanup(code);
    };

    // The engine owns SIGINT/SIGTERM: its gracefulShutdown posts a final
    // "stopped" status to the API before exiting, so Telegram /status updates
    // on shutdown. If the CLI also handled these signals here and called
    // process.exit first, that stopped report would never run and /status would
    // show a stale "running" until the KV TTL expired. We hook only "exit" to
    // guarantee the lockfile is released once the process actually ends.
    process.on("exit", () => cleanup());

    preflightWarnings();
    console.log("Starting Prism trading agent...");
    // Deferred: run-engine pulls the whole engine graph (and redirects
    // stdout/stderr to logs/engine.log at import). Importing it here keeps
    // `prism dev --help` light; the engine starts exactly as before once
    // the command actually runs.
    const { runEngine } = await import("../engine/run-engine.js");
    await runEngine();
    // runEngine blocks until the engine exits; the following line is only
    // reached if it returns without a fatal error.
    doCleanup(0);
  });
