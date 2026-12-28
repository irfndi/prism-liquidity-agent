import { Command } from "commander";
import { isBlizzDisqualifiedKernel } from "../engine/blood-copy-signal-kernels.js";
import {
  fetchBlizzAssessBatch,
  normalizeBlizzApiUrl,
  parseBlizzAssessResponse,
  resolveBlizzAssessPeriodDays,
  shouldSendBlizzApiKey,
  type BlizzAssessPeriodDays,
  type BlizzGateAssessment,
  type BlizzTier,
  type BlizzVerdictCode,
  type BlizzWalletAssessment,
} from "../engine/blizz-wallet-service.js";

/**
 * `prism blizz assess <wallet...>` — read-only Blizz wallet-quality lookup.
 *
 * Blizz grades coin-trading wallets, not DLMM LP skill; this operator view
 * exists to inspect the same verdicts the opt-in copy-signal overlay
 * consults. It never writes config or the DB, never touches
 * `COPY_SIGNAL_WALLETS`, and never logs the API key (`BLIZZ_API_KEY` is
 * read from the environment/`.env` only and sent over HTTPS anywhere or
 * loopback HTTP, mirroring the engine rule).
 */

const WALLET_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const BATCH_SIZE = 10;

interface AssessOptions {
  readonly period?: string;
  readonly json?: boolean;
}

interface CliErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly error?: string;
  readonly errorDescription?: string;
  readonly requestId?: string;
}

interface WalletView {
  readonly wallet: string;
  readonly verdict: BlizzVerdictCode | null;
  readonly tier: BlizzTier;
  readonly headline: string | null;
  readonly period: BlizzAssessPeriodDays | null;
  readonly disqualified: boolean;
  readonly gates: ReadonlyArray<BlizzGateAssessment>;
}

function failJson(payload: CliErrorPayload): never {
  console.log(JSON.stringify({ ok: false, ...payload }));
  process.exit(1);
}

function parsePeriod(raw: string | undefined): BlizzAssessPeriodDays {
  if (raw === undefined) {
    return resolveBlizzAssessPeriodDays(process.env.BLIZZ_WALLET_ASSESS_PERIOD_DAYS);
  }
  const value = raw.trim();
  if (value === "7" || value === "14" || value === "30") {
    return resolveBlizzAssessPeriodDays(value);
  }
  failJson({
    code: "invalid_period",
    message: `--period must be one of 7, 14, 30 (got: ${value.slice(0, 32)})`,
  });
}

function requireWallets(walletsArg: ReadonlyArray<string>): string[] {
  const wallets = [...new Set(walletsArg.map((w) => w.trim()).filter((w) => w.length > 0))];
  if (wallets.length === 0) {
    failJson({
      code: "usage",
      message: "usage: prism blizz assess <wallet...> [--period 7|14|30] [--json]",
    });
  }
  for (const wallet of wallets) {
    if (!WALLET_PATTERN.test(wallet)) {
      failJson({
        code: "invalid_wallet",
        message: `not a Solana wallet address: ${wallet.slice(0, 48)}`,
      });
    }
  }
  return wallets;
}

function httpErrorCode(status: number | null, error: string | null): string {
  if (error === "missing_api_key") return "missing_api_key";
  if (status === 401 || status === 403) return "access_denied";
  if (status === 429) return "rate_limited";
  if (status === 503) return "blizz_unavailable";
  return "blizz_request_failed";
}

async function fetchAllAssessments(
  wallets: ReadonlyArray<string>,
  settings: {
    readonly blizzApiKey: string;
    readonly blizzApiUrl: string;
    readonly blizzWalletAssessEnabled: boolean;
    readonly blizzWalletAssessPeriodDays: BlizzAssessPeriodDays;
  },
  period: BlizzAssessPeriodDays,
): Promise<Map<string, BlizzWalletAssessment>> {
  const assessments = new Map<string, BlizzWalletAssessment>();
  for (let start = 0; start < wallets.length; start += BATCH_SIZE) {
    const batch = wallets.slice(start, start + BATCH_SIZE);
    const outcome = await fetchBlizzAssessBatch(batch, settings);
    if (outcome.raw === null) {
      failJson({
        code: httpErrorCode(outcome.httpStatus, outcome.error),
        message: "Blizz wallet assess request failed",
        ...(outcome.httpStatus !== null && { status: outcome.httpStatus }),
        ...(outcome.error !== null && { error: outcome.error }),
        ...(outcome.errorDescription !== null && { errorDescription: outcome.errorDescription }),
        ...(outcome.requestId !== null && { requestId: outcome.requestId }),
      });
    }
    for (const [wallet, assessment] of parseBlizzAssessResponse(outcome.raw, batch, period)) {
      assessments.set(wallet, assessment);
    }
  }
  return assessments;
}

async function walletView(
  assessment: BlizzWalletAssessment | undefined,
  wallet: string,
): Promise<WalletView> {
  if (assessment === undefined) {
    return {
      wallet,
      verdict: null,
      tier: null,
      headline: null,
      period: null,
      disqualified: false,
      gates: [],
    };
  }
  return {
    wallet,
    verdict: assessment.verdictCode,
    tier: assessment.tier,
    headline: assessment.headline,
    period: assessment.period,
    disqualified: await isBlizzDisqualifiedKernel(assessment.verdictCode),
    gates: assessment.gates,
  };
}

function formatHumanViews(
  views: ReadonlyArray<WalletView>,
  period: BlizzAssessPeriodDays,
  missing: ReadonlyArray<string>,
): string {
  const lines = [`Blizz wallet assessments (period ${period}d, read-only)`];
  for (const view of views) {
    const verdict = view.verdict ?? "unknown";
    const tier = view.tier ?? "—";
    const headline =
      view.headline !== null && view.headline.length > 0 ? ` — ${view.headline}` : "";
    const marker = view.disqualified
      ? " [do_not_copy: loses copy-signal boost when overlay enabled]"
      : "";
    lines.push(`  ${view.wallet}  ${verdict}  tier=${tier}${headline}${marker}`);
    for (const gate of view.gates) {
      lines.push(`    gate ${gate.id}: ${gate.status}${gate.title ? ` — ${gate.title}` : ""}`);
    }
  }
  if (missing.length > 0) {
    lines.push(
      `warning: ${missing.length} requested wallet(s) missing from the Blizz response (treated as unknown): ${missing.join(", ")}`,
    );
  }
  return lines.join("\n");
}

async function runAssess(walletsArg: ReadonlyArray<string>, options: AssessOptions): Promise<void> {
  const json = options.json === true;
  const period = parsePeriod(options.period);
  const wallets = requireWallets(walletsArg);
  const apiKey = (process.env.BLIZZ_API_KEY ?? "").trim();
  if (apiKey.length === 0) {
    failJson({
      code: "missing_api_key",
      message:
        "BLIZZ_API_KEY is not set — set it in .env (env-only secret) to assess wallets with Blizz",
    });
  }
  const settings = {
    blizzApiKey: apiKey,
    blizzApiUrl: normalizeBlizzApiUrl(process.env.BLIZZ_API_URL),
    blizzWalletAssessEnabled: true,
    blizzWalletAssessPeriodDays: period,
  };
  // Refuse remote cleartext locally: the key must never travel over plain
  // HTTP to a non-loopback host. Loopback HTTP stays allowed for local stubs.
  if (!shouldSendBlizzApiKey(settings)) {
    failJson({
      code: "insecure_blizz_url",
      message:
        "BLIZZ_API_URL must be HTTPS (or loopback HTTP for a local stub) — refusing to send the API key over remote cleartext HTTP",
    });
  }
  const assessments = await fetchAllAssessments(wallets, settings, period);
  const views = await Promise.all(
    wallets.map((wallet) => walletView(assessments.get(wallet), wallet)),
  );
  // Deterministic exit semantics: a valid 200 that omits requested wallets
  // still exits 0; omissions are reported (`missing`) and treated as unknown
  // (fail-open), never as an error.
  const missing = wallets.filter((wallet) => !assessments.has(wallet));
  if (json) {
    console.log(JSON.stringify({ ok: true, period, missing, wallets: views }, null, 2));
    return;
  }
  console.log(formatHumanViews(views, period, missing));
}

const assessCommand = new Command("assess")
  .description("Assess wallet(s) with Blizz coin-trading quality verdicts (read-only)")
  .argument("[wallets...]", "Solana wallet address(es) to assess")
  .option(
    "--period <days>",
    "Assessment lookback window: 7 | 14 | 30 (default: BLIZZ_WALLET_ASSESS_PERIOD_DAYS or 14)",
  )
  .option("-j, --json", "Emit one JSON envelope")
  .action(async (walletsArg: string[], options: AssessOptions) => {
    await runAssess(walletsArg ?? [], options);
  });

export const blizzCommand = new Command("blizz")
  .description("Assess copy-trading wallets with Blizz wallet-quality verdicts (read-only)")
  .addCommand(assessCommand);
