#!/usr/bin/env bun
/**
 * Daily prism-api request-volume check against the Workers Free quota (#1251).
 *
 * Queries Cloudflare Workers analytics (`workersInvocationsAdaptive`) for one
 * UTC day and exits 2 when the total reaches the alert threshold (default
 * 20,000/day), so the scheduled `worker-usage-alert.yml` workflow can open one
 * deduplicated issue. Exit 0 is under the threshold, 1 is a query or config
 * error.
 *
 * Usage:
 *   bun run scripts/worker-usage-alert.ts [--day YYYY-MM-DD]
 *     [--threshold N] [--json] [--github-output]
 *
 * Env: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (required),
 * WORKER_USAGE_SCRIPT_NAME (default prism-api), WORKER_USAGE_ALERT_THRESHOLD
 * (default 20000), WORKER_USAGE_GRAPHQL_URL (test override).
 *
 * In CI the workflow feeds CLOUDFLARE_API_TOKEN from the WORKER_USAGE_CF_TOKEN
 * repository secret when that is set, so a token carrying Account Analytics:
 * Read can live apart from the deploy token.
 */
import { appendFileSync } from "node:fs";
import { z } from "zod";

const DEFAULT_SCRIPT_NAME = "prism-api";
const DEFAULT_THRESHOLD = 20_000;
const DEFAULT_GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const DAY_MS = 24 * 60 * 60 * 1000;
const ROW_LIMIT = 10_000;

const DAILY_USAGE_QUERY = `query DailyWorkerInvocations($accountTag: string!, $scriptName: string!, $start: string!, $end: string!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workersInvocationsAdaptive(limit: ${ROW_LIMIT}, filter: { scriptName: $scriptName, datetime_geq: $start, datetime_lt: $end }, orderBy: [datetime_ASC]) {
        sum { requests }
        dimensions { datetime }
      }
    }
  }
}`;

const analyticsResponseSchema = z.object({
  data: z
    .object({
      viewer: z.object({
        accounts: z.array(
          z.object({
            workersInvocationsAdaptive: z.array(
              z.object({ sum: z.object({ requests: z.number() }) }),
            ),
          }),
        ),
      }),
    })
    .nullish(),
  errors: z.array(z.object({ message: z.string() })).nullish(),
});

type AnalyticsResponse = z.infer<typeof analyticsResponseSchema>;

interface CliOptions {
  readonly day: string;
  readonly threshold: number;
  readonly json: boolean;
  readonly githubOutput: boolean;
}

interface UsageTotals {
  readonly requests: number;
  readonly rows: number;
}

interface UsageReport extends UsageTotals {
  readonly scriptName: string;
  readonly day: string;
  readonly threshold: number;
  readonly breach: boolean;
}

function fail(message: string): never {
  console.error(`worker-usage-alert: ${message}`);
  process.exit(1);
}

function utcDayStartMs(day: string): number {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day) {
    fail(`invalid --day "${day}" (expected YYYY-MM-DD)`);
  }
  return ms;
}

function defaultDay(nowMs = Date.now()): string {
  return new Date(nowMs - DAY_MS).toISOString().slice(0, 10);
}

function parsePositiveInt(raw: string, label: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    fail(`invalid ${label} "${raw}" (expected a positive integer)`);
  }
  return parsed;
}

function thresholdFromEnv(): number {
  const raw = process.env.WORKER_USAGE_ALERT_THRESHOLD;
  if (raw === undefined || raw.trim() === "") return DEFAULT_THRESHOLD;
  return parsePositiveInt(raw, "WORKER_USAGE_ALERT_THRESHOLD");
}

function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) fail(`${flag} needs a value`);
  return value;
}

function printUsage(): void {
  console.log(
    "Usage: bun run scripts/worker-usage-alert.ts [--day YYYY-MM-DD] [--threshold N] [--json] [--github-output]",
  );
}

function parseArgs(argv: readonly string[]): CliOptions {
  let day = defaultDay();
  let threshold: number | undefined;
  let json = false;
  let githubOutput = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--day") {
      day = takeValue(argv, i + 1, "--day");
      i += 1;
    } else if (arg === "--threshold") {
      threshold = parsePositiveInt(takeValue(argv, i + 1, "--threshold"), "--threshold");
      i += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--github-output") {
      githubOutput = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      fail(`unknown argument "${arg}"`);
    }
  }
  return { day, threshold: threshold ?? thresholdFromEnv(), json, githubOutput };
}

function sumRequests(response: AnalyticsResponse): UsageTotals {
  if (response.errors !== undefined && response.errors !== null && response.errors.length > 0) {
    const messages = response.errors.map((entry) => entry.message).join("; ");
    fail(`Cloudflare analytics error: ${messages === "" ? "unknown error" : messages}`);
  }
  const rows = response.data?.viewer.accounts[0]?.workersInvocationsAdaptive;
  if (rows === undefined) fail("unexpected Cloudflare analytics response shape");
  let requests = 0;
  for (const row of rows) requests += row.sum.requests;
  return { requests, rows: rows.length };
}

function isoSecond(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

async function fetchDailyRequests(
  token: string,
  accountId: string,
  scriptName: string,
  day: string,
): Promise<UsageTotals> {
  const startMs = utcDayStartMs(day);
  const url = process.env.WORKER_USAGE_GRAPHQL_URL ?? DEFAULT_GRAPHQL_URL;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: DAILY_USAGE_QUERY,
        variables: {
          accountTag: accountId,
          scriptName,
          start: isoSecond(startMs),
          end: isoSecond(startMs + DAY_MS),
        },
      }),
    });
  } catch (cause) {
    fail(`analytics request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    fail(
      `analytics request returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`,
    );
  }
  const payload: unknown = await response.json().catch(() => null);
  const parsed = analyticsResponseSchema.safeParse(payload);
  if (!parsed.success) fail("unexpected Cloudflare analytics response shape");
  const summed = sumRequests(parsed.data);
  if (summed.rows >= ROW_LIMIT) {
    console.error(
      `worker-usage-alert: row limit ${ROW_LIMIT} reached for ${day}; request total may be truncated`,
    );
  }
  return summed;
}

function writeGithubOutput(report: UsageReport): void {
  const target = process.env.GITHUB_OUTPUT;
  if (target === undefined || target === "") return;
  const lines = [
    `day=${report.day}`,
    `requests=${report.requests}`,
    `threshold=${report.threshold}`,
    `breach=${report.breach}`,
  ];
  try {
    appendFileSync(target, `${lines.join("\n")}\n`);
  } catch (cause) {
    fail(
      `could not write GITHUB_OUTPUT: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  utcDayStartMs(options.day);
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (token === undefined || token.trim() === "") {
    fail("CLOUDFLARE_API_TOKEN is not set (needs Account Analytics: Read)");
  }
  if (accountId === undefined || accountId.trim() === "") {
    fail("CLOUDFLARE_ACCOUNT_ID is not set");
  }
  const scriptName = process.env.WORKER_USAGE_SCRIPT_NAME ?? DEFAULT_SCRIPT_NAME;
  const totals = await fetchDailyRequests(token, accountId, scriptName, options.day);
  const report: UsageReport = {
    scriptName,
    day: options.day,
    requests: totals.requests,
    rows: totals.rows,
    threshold: options.threshold,
    breach: totals.requests >= options.threshold,
  };
  if (options.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(
      `${report.scriptName} ${report.day}: ${report.requests} requests (alert threshold ${report.threshold}/day)`,
    );
  }
  if (report.breach) {
    console.error(
      `::warning::${report.scriptName} served ${report.requests} requests on ${report.day} (threshold ${report.threshold})`,
    );
  }
  if (options.githubOutput) writeGithubOutput(report);
  process.exit(report.breach ? 2 : 0);
}

await main();
