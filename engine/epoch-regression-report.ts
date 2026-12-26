/**
 * Maintainer-facing regression report payload + GitHub filing.
 *
 * Built purely from `EpochRegressionDetail` so the same builder backs the CLI
 * and MCP surfaces. Filing is idempotent per epoch (deterministic dedupe key in
 * the issue title) and never closes issues or opens pull requests. Auth comes
 * from the operator's existing `gh` login or a `GITHUB_TOKEN` env var — never
 * from config.
 */
import { execFileSync } from "node:child_process";
import * as Schema from "effect/Schema";
import { SECRET_ENV_KEYS } from "./logger.js";
import { EPOCH_REGRESSION_EVIDENCE_LIMIT, type EpochRegressionDetail } from "./epoch-regression.js";

const GITHUB_REPO = "irfndi/prism-liquidity-agent";
const MAX_BODY_CHARS = 55_000;
const TITLE_MAX_CHARS = 200;
const CLOSE_REASON_MAX_CHARS = 160;

export interface EpochRegressionIssuePayload {
  readonly dedupeKey: string;
  readonly marker: string;
  readonly title: string;
  readonly body: string;
  /** Evidence rows actually rendered in the body. */
  readonly evidenceRows: number;
  /** Total closes attributed to the epoch window. */
  readonly totalEvidenceRows: number;
  readonly truncatedEvidence: boolean;
}

function dedupeKeyOf(detail: EpochRegressionDetail): string {
  const kind = detail.epoch?.kind ?? detail.status.epochType ?? "unknown";
  const epoch = detail.epoch?.id ?? detail.status.epoch ?? "unknown";
  return `prism-epoch-regression:${kind}:${epoch}`;
}

function redactUrls(text: string): string {
  // Drop the ENTIRE URL (scheme, host, port, path, query, fragment): the issue
  // is public and server hostnames/RPC endpoints must never appear in it.
  return text.replace(/https?:\/\/[^\s<>"'`)\]]+/g, (raw) => {
    const trailing = raw.match(/[.,;:!?]+$/)?.[0] ?? "";
    return `[REDACTED_URL]${trailing}`;
  });
}

/**
 * Redact secrets from report text while preserving the evidence numbers and
 * pool addresses a maintainer needs to reproduce the claim.
 */
function redactEpochEvidenceText(text: string): string {
  let out = redactUrls(text);
  for (const key of SECRET_ENV_KEYS) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value.length >= 8 && out.includes(value)) {
      out = out.split(value).join("[REDACTED]");
    }
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._+/=-]{8,}/gi, "Bearer [REDACTED]");
  out = out.replace(
    /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g,
    "[REDACTED_KEY]",
  );
  out = out.replace(
    /(["'])(api[-_]?key|apikey|access[-_]?token|auth[-_]?token|token|secret|password|passwd|authorization|private[-_]?key)\1\s*:\s*("[^"]*"|'[^']*'|[^\s,}]+)/gi,
    "$1$2$1:[REDACTED]",
  );
  out = out.replace(
    /\b(api[-_]?key|apikey|access[-_]?token|auth[-_]?token|token|secret|password|passwd|authorization|private[-_]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s&"',}]+)/gi,
    "$1$2[REDACTED]",
  );
  return out;
}

/**
 * Free-text evidence fields (close reasons/labels) can contain arbitrary
 * addresses, signatures or hostnames; scrub those before they can enter a
 * public issue. Explicit evidence columns (pool address, commit sha) are
 * rendered separately and never pass through this.
 */
function redactPrivateFreeText(text: string): string {
  let out = redactEpochEvidenceText(text);
  // Base58 pubkeys/wallet addresses/signatures.
  out = out.replace(/\b[1-9A-HJ-NP-Za-km-z]{32,90}\b/g, "[REDACTED_ADDRESS]");
  // Hex transaction signatures / private keys (64+ hex).
  out = out.replace(/\b[a-fA-F0-9]{64,}\b/g, "[REDACTED_KEY]");
  // Bare hostnames (e.g. rpc.example.com) without a URL scheme.
  out = out.replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, "[REDACTED_HOST]");
  return out;
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value))
    return "unpriced (not scored)";
  return `$${value.toFixed(2)}`;
}

function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(1)}%`;
}

function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "unknown";
  return new Date(ms).toISOString();
}

function metricLabel(detail: EpochRegressionDetail): string {
  const metric = detail.metric ?? detail.status.metric;
  if (metric === "winrate-drop") return "win-rate drop";
  if (metric === "net-pnl-drop") return "net PnL drop";
  return "no regression metric";
}

function thresholdLine(detail: EpochRegressionDetail): string {
  const t = detail.thresholds;
  const base = `at least ${t.minPricedTrades} priced closes in BOTH epochs`;
  if ((detail.metric ?? detail.status.metric) === "winrate-drop") {
    return `win rate down >= ${t.winRateDropPp}pp, ${base}`;
  }
  return `net PnL down >= ${Math.round(t.pnlDropRelative * 100)}% and >= $${t.pnlDropMinUsd}, ${base}`;
}

function formatCloseReason(reason: string | null): string {
  const trimmed = reason?.replace(/\s+/g, " ").trim() ?? "";
  if (trimmed.length === 0) return "unreported (not recorded)";
  const clipped =
    trimmed.length > CLOSE_REASON_MAX_CHARS
      ? `${trimmed.slice(0, CLOSE_REASON_MAX_CHARS - 1)}…`
      : trimmed;
  return redactPrivateFreeText(clipped);
}

interface BodyOptions {
  readonly evidenceLimit: number;
}

interface BuiltBody {
  readonly body: string;
  readonly evidenceRows: number;
  readonly truncated: boolean;
}

// oxlint-disable-next-line complexity -- one markdown formatter for identity, verdict, numbers, evidence and notes.
function bodyFor(
  detail: EpochRegressionDetail,
  payloadMeta: {
    readonly dedupeKey: string;
    readonly marker: string;
  },
  options: BodyOptions,
): BuiltBody {
  const epoch = detail.epoch;
  const current = detail.current;
  const previous = detail.previous;
  const total = detail.totalEvidenceRows;
  const shown = detail.evidence.slice(0, options.evidenceLimit);
  const truncated = shown.length < detail.evidence.length;

  const lines: string[] = [
    payloadMeta.marker,
    `## Epoch regression: ${epoch?.kind ?? "unknown"} epoch \`${epoch?.id ?? "unknown"}\``,
    "",
    `**Dedupe key:** \`${payloadMeta.dedupeKey}\``,
    "",
    "### Epoch identity",
    "",
    `- Kind: \`${epoch?.kind ?? detail.status.epochType ?? "unknown"}\``,
    `- Epoch ID: \`${epoch?.id ?? detail.status.epoch ?? "unknown"}\``,
    `- Prism version: \`${epoch?.prismVersion ?? "unknown"}\``,
    `- Commit: \`${epoch?.gitSha ?? "unknown"}\``,
    `- Bundle sha: \`${epoch?.bundleSha ?? "unknown"}\``,
    `- Config version: \`${epoch?.configVersion ?? "n/a"}\``,
    `- Config source: \`${epoch?.source ?? "n/a"}\``,
    `- Label: ${epoch?.label === null || epoch?.label === undefined ? "n/a" : redactPrivateFreeText(epoch.label)}`,
    `- Started at: ${formatTime(epoch?.startedAtMs ?? null)}`,
    `- Attribution: ${epoch?.kind === "config" ? "ENTRY time" : "CLOSE time"}`,
    "",
    "### Regression verdict",
    "",
    `- Metric: **${metricLabel(detail)}**`,
    `- Threshold hit: ${thresholdLine(detail)}`,
    `- Delta vs previous epoch: ${detail.delta === null ? "n/a" : detail.delta.toFixed(2)}`,
    `- Reasons: ${detail.status.reasons.length > 0 ? detail.status.reasons.join(", ") : "none"}`,
    "",
    "### Epoch numbers",
    "",
    "| Metric | Previous epoch | Current epoch |",
    "| --- | --- | --- |",
    `| Priced closes | ${previous?.pricedTrades ?? "n/a"} | ${current?.pricedTrades ?? "n/a"} |`,
    `| Closed trades | ${previous?.closedTrades ?? "n/a"} | ${current?.closedTrades ?? "n/a"} |`,
    `| Unpriced closes (not scored) | ${previous?.unpricedTrades ?? "n/a"} | ${current?.unpricedTrades ?? "n/a"} |`,
    `| Win rate | ${formatPct(previous?.winRatePct)} | ${formatPct(current?.winRatePct)} |`,
    `| Net realized PnL | ${formatUsd(previous?.netRealizedPnlUsd)} | ${formatUsd(current?.netRealizedPnlUsd)} |`,
    `| Wins / losses / neutrals | ${previous === null ? "n/a" : `${previous.wins}/${previous.losses}/${previous.neutrals}`} | ${current === null ? "n/a" : `${current.wins}/${current.losses}/${current.neutrals}`} |`,
    `| Claimed fees | ${formatUsd(previous?.claimedFeesUsd)} | ${formatUsd(current?.claimedFeesUsd)} |`,
    `| Claimed rewards | ${formatUsd(previous?.claimedRewardsUsd)} | ${formatUsd(current?.claimedRewardsUsd)} |`,
    "",
    "### Closes in the epoch window",
    "",
    `Window: ${epoch?.kind === "config" ? "positions entered" : "positions closed"} from ${formatTime(epoch?.startedAtMs ?? null)}. Showing ${shown.length} of ${total} closes${truncated ? " (bounded table)" : ""}.`,
    "",
  ];

  if (shown.length === 0) {
    lines.push("_No per-close evidence rows are available for this window._");
  } else {
    lines.push("| Pool | Closed at | Realized PnL (USD) | Close reason |");
    lines.push("| --- | --- | --- | --- |");
    for (const row of shown) {
      lines.push(
        `| \`${row.poolAddress}\` | ${formatTime(row.closedAtMs)} | ${formatUsd(row.realizedPnlUsd)} | ${cell(formatCloseReason(row.closeReason))} |`,
      );
    }
  }

  lines.push(
    "",
    "### Evidence notes",
    "",
    "- Closes with no realized PnL are shown as `unpriced (not scored)` and are excluded from win rate / net PnL; they are never treated as zero.",
    "- A missing close reason is shown as `unreported (not recorded)` (the EXIT event carried no exitReason/reasoning).",
    "- Numbers come from the local profile SQLite ledger: closed positions rows, deploy/config epoch markers in the `metadata` table, and EXIT position events.",
    "- Diagnostic report only: it never closes issues, opens pull requests, or changes trading behaviour.",
    "",
    `_Generated by Prism epoch-regression reporting for commit \`${epoch?.gitSha ?? "unknown"}\` — secret URLs/credentials were redacted automatically._`,
  );

  return { body: redactEpochEvidenceText(lines.join("\n")), evidenceRows: shown.length, truncated };
}

/** Build the bounded, redacted GitHub issue payload for a tripped epoch. */
// oxlint-disable-next-line complexity -- payload assembly + bounded-evidence retry in one pure builder.
export function buildEpochRegressionIssuePayload(
  detail: EpochRegressionDetail,
): EpochRegressionIssuePayload {
  const dedupeKey = dedupeKeyOf(detail);
  const marker = `<!-- ${dedupeKey} -->`;
  const kind = detail.epoch?.kind ?? detail.status.epochType ?? "unknown";
  const epochId = detail.epoch?.id ?? detail.status.epoch ?? "unknown";
  const title = redactEpochEvidenceText(
    `[epoch-regression] ${dedupeKey} (${kind} ${epochId}): ${metricLabel(detail)}`,
  ).slice(0, TITLE_MAX_CHARS);

  let limit = Math.min(detail.evidence.length, EPOCH_REGRESSION_EVIDENCE_LIMIT);
  let built = bodyFor(detail, { dedupeKey, marker }, { evidenceLimit: limit });
  while (built.body.length > MAX_BODY_CHARS) {
    if (limit === 0) break;
    limit = Math.floor(limit / 2);
    built = bodyFor(detail, { dedupeKey, marker }, { evidenceLimit: limit });
  }
  const body =
    built.body.length > MAX_BODY_CHARS
      ? `${built.body.slice(0, MAX_BODY_CHARS - 40)}\n\n_…truncated to fit GitHub body limit._`
      : built.body;
  return {
    dedupeKey,
    marker,
    title,
    body,
    evidenceRows: built.evidenceRows,
    totalEvidenceRows: detail.totalEvidenceRows,
    truncatedEvidence:
      built.truncated ||
      built.evidenceRows < detail.evidence.length ||
      detail.totalEvidenceRows > built.evidenceRows,
  };
}

export interface EpochRegressionIssueFileResult {
  readonly ok: boolean;
  readonly filed: boolean;
  readonly mode:
    | "created"
    | "commented"
    | "already_filed"
    | "dry_run"
    | "unauthenticated"
    | "failed";
  readonly issueUrl: string | null;
  readonly reason?: string;
  readonly remediation?: string;
  readonly payload: EpochRegressionIssuePayload;
}

interface RunnerResult {
  readonly ok: boolean;
  readonly stdout?: string;
  readonly error?: string;
}

type Runner = (args: ReadonlyArray<string>) => RunnerResult;

function defaultRunner(args: ReadonlyArray<string>): RunnerResult {
  try {
    const stdout = execFileSync("gh", [...args], {
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

interface ExistingIssue {
  readonly number: number;
  readonly url: string;
  readonly title: string;
}

const ExistingIssueJsonSchema = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      number: Schema.Number,
      url: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
    }),
  ),
);

function parseExistingIssues(raw: string | undefined): ExistingIssue[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  try {
    const parsed = Schema.decodeUnknownSync(ExistingIssueJsonSchema)(raw);
    return parsed
      .filter((item) => Number.isFinite(item.number))
      .map((item) => ({
        number: item.number,
        url: item.url ?? "",
        title: item.title ?? "",
      }));
  } catch {
    return [];
  }
}

const ExistingIssueDetailsJsonStringSchema = Schema.fromJsonString(
  Schema.Struct({
    body: Schema.optional(Schema.String),
    comments: Schema.optional(
      Schema.Array(Schema.Struct({ body: Schema.optional(Schema.String) })),
    ),
  }),
);

const GithubSearchJsonStringSchema = Schema.fromJsonString(
  Schema.Struct({
    items: Schema.optional(
      Schema.Array(
        Schema.Struct({
          number: Schema.optional(Schema.Number),
          title: Schema.optional(Schema.String),
          html_url: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
);

const GithubCreatedIssueJsonStringSchema = Schema.fromJsonString(
  Schema.Struct({
    html_url: Schema.optional(Schema.String),
  }),
);

function issueDetailsContainMarker(
  body: string | undefined,
  comments: ReadonlyArray<{ readonly body?: string | undefined }> | undefined,
  marker: string,
): boolean {
  if (body?.includes(marker) === true) return true;
  return (comments ?? []).some((comment) => comment.body?.includes(marker) === true);
}

function parseGithubJsonText<T>(schema: Schema.Decoder<T>, rawText: string): T | null {
  try {
    return Schema.decodeUnknownSync(schema)(rawText);
  } catch {
    return null;
  }
}

// oxlint-disable-next-line complexity -- dedupe search + create/comment branches in one gh flow.
async function fileWithGh(
  payload: EpochRegressionIssuePayload,
  runner: Runner,
): Promise<EpochRegressionIssueFileResult> {
  const listed = runner([
    "issue",
    "list",
    "--repo",
    GITHUB_REPO,
    "--state",
    "all",
    "--search",
    `in:title "${payload.dedupeKey}"`,
    "--json",
    "number,title,url",
    "--limit",
    "10",
  ]);
  if (!listed.ok) {
    return {
      ok: false,
      filed: false,
      mode: "failed",
      issueUrl: null,
      reason: `gh issue list failed: ${redactEpochEvidenceText(listed.error ?? "unknown error")}`,
      remediation: "Check `gh auth status` and network access, then retry.",
      payload,
    };
  }
  const existing = parseExistingIssues(listed.stdout).find((issue) =>
    issue.title.includes(payload.dedupeKey),
  );
  if (existing !== undefined) {
    const details = runner([
      "issue",
      "view",
      String(existing.number),
      "--repo",
      GITHUB_REPO,
      "--json",
      "body,comments",
    ]);
    const parsedDetails = details.ok
      ? parseGithubJsonText(ExistingIssueDetailsJsonStringSchema, details.stdout ?? "")
      : null;
    if (
      parsedDetails !== null &&
      issueDetailsContainMarker(parsedDetails.body, parsedDetails.comments, payload.marker)
    ) {
      return {
        ok: true,
        filed: false,
        mode: "already_filed",
        issueUrl: existing.url || null,
        payload,
      };
    }
    const commented = runner([
      "issue",
      "comment",
      String(existing.number),
      "--repo",
      GITHUB_REPO,
      "--body",
      payload.body,
    ]);
    if (!commented.ok) {
      return {
        ok: false,
        filed: false,
        mode: "failed",
        issueUrl: existing.url || null,
        reason: `gh issue comment failed: ${redactEpochEvidenceText(commented.error ?? "unknown error")}`,
        remediation: "Check `gh auth status` and repo issue permissions, then retry.",
        payload,
      };
    }
    return {
      ok: true,
      filed: true,
      mode: "commented",
      issueUrl: existing.url || null,
      payload,
    };
  }
  const created = runner([
    "issue",
    "create",
    "--repo",
    GITHUB_REPO,
    "--title",
    payload.title,
    "--body",
    payload.body,
  ]);
  if (!created.ok) {
    return {
      ok: false,
      filed: false,
      mode: "failed",
      issueUrl: null,
      reason: `gh issue create failed: ${redactEpochEvidenceText(created.error ?? "unknown error")}`,
      remediation: "Check `gh auth status` and repo issue permissions, then retry.",
      payload,
    };
  }
  const url =
    created.stdout
      ?.split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("http"))
      .at(-1) ?? null;
  return { ok: true, filed: true, mode: "created", issueUrl: url, payload };
}

// oxlint-disable-next-line complexity -- search + create/comment branches in one REST flow.
async function fileWithToken(
  payload: EpochRegressionIssuePayload,
  token: string,
  fetcher: typeof fetch,
): Promise<EpochRegressionIssueFileResult> {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "prism-epoch-regression",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  try {
    const search = await fetcher(
      `https://api.github.com/search/issues?q=${encodeURIComponent(`repo:${GITHUB_REPO} is:issue in:title "${payload.dedupeKey}"`)}`,
      { headers },
    );
    if (!search.ok) {
      return {
        ok: false,
        filed: false,
        mode: "failed",
        issueUrl: null,
        reason: `GitHub issue search failed with HTTP ${search.status}`,
        remediation: "Verify GITHUB_TOKEN can read issues on the repository, then retry.",
        payload,
      };
    }
    const searchJson = parseGithubJsonText(GithubSearchJsonStringSchema, await search.text());
    const items = searchJson?.items ?? [];
    const existing = items.find((item) => item.title?.includes(payload.dedupeKey) === true);
    if (existing !== undefined && existing.number !== undefined) {
      const existingUrl = existing.html_url ?? null;
      const detailsResp = await fetcher(
        `https://api.github.com/repos/${GITHUB_REPO}/issues/${existing.number}`,
        { headers },
      );
      const commentsResp = await fetcher(
        `https://api.github.com/repos/${GITHUB_REPO}/issues/${existing.number}/comments`,
        { headers },
      );
      const details = detailsResp.ok
        ? parseGithubJsonText(ExistingIssueDetailsJsonStringSchema, await detailsResp.text())
        : null;
      const commentBodies = commentsResp.ok
        ? parseGithubJsonText(
            Schema.fromJsonString(
              Schema.Array(Schema.Struct({ body: Schema.optional(Schema.String) })),
            ),
            await commentsResp.text(),
          )
        : null;
      if (
        issueDetailsContainMarker(details?.body, commentBodies ?? details?.comments, payload.marker)
      ) {
        return { ok: true, filed: false, mode: "already_filed", issueUrl: existingUrl, payload };
      }
      const comment = await fetcher(
        `https://api.github.com/repos/${GITHUB_REPO}/issues/${existing.number}/comments`,
        { method: "POST", headers, body: JSON.stringify({ body: payload.body }) },
      );
      if (!comment.ok) {
        return {
          ok: false,
          filed: false,
          mode: "failed",
          issueUrl: existingUrl,
          reason: `GitHub comment failed with HTTP ${comment.status}`,
          remediation: "Verify GITHUB_TOKEN can comment on issues on the repository, then retry.",
          payload,
        };
      }
      return { ok: true, filed: true, mode: "commented", issueUrl: existingUrl, payload };
    }
    const created = await fetcher(`https://api.github.com/repos/${GITHUB_REPO}/issues`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: payload.title, body: payload.body }),
    });
    if (!created.ok) {
      return {
        ok: false,
        filed: false,
        mode: "failed",
        issueUrl: null,
        reason: `GitHub issue create failed with HTTP ${created.status}`,
        remediation: "Verify GITHUB_TOKEN has issues:write on the repository, then retry.",
        payload,
      };
    }
    const createdJson = parseGithubJsonText(
      GithubCreatedIssueJsonStringSchema,
      await created.text(),
    );
    return {
      ok: true,
      filed: true,
      mode: "created",
      issueUrl: createdJson?.html_url ?? null,
      payload,
    };
  } catch (error) {
    return {
      ok: false,
      filed: false,
      mode: "failed",
      issueUrl: null,
      reason: `GitHub request failed: ${redactEpochEvidenceText(error instanceof Error ? error.message : String(error))}`,
      remediation: "Check network access and GITHUB_TOKEN, then retry.",
      payload,
    };
  }
}

export interface FileEpochRegressionOptions {
  readonly dryRun?: boolean | undefined;
  readonly runner?: Runner | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetcher?: typeof fetch | undefined;
}

/**
 * File the current epoch regression to GitHub, idempotent per epoch id.
 * Unauthenticated operation returns an actionable failure (never a silent
 * no-op). Never closes issues or touches pull requests.
 */
// oxlint-disable-next-line complexity -- auth-mode dispatch (gh / token / actionable failure).
export async function fileEpochRegressionIssue(
  detail: EpochRegressionDetail,
  options: FileEpochRegressionOptions = {},
): Promise<EpochRegressionIssueFileResult> {
  const payload = buildEpochRegressionIssuePayload(detail);
  if (options.dryRun === true) {
    return { ok: true, filed: false, mode: "dry_run", issueUrl: null, payload };
  }
  const runner = options.runner ?? defaultRunner;
  const auth = runner(["auth", "status"]);
  if (auth.ok) return fileWithGh(payload, runner);
  const env = options.env ?? process.env;
  const token = env.GITHUB_TOKEN?.trim() ?? env.GH_TOKEN?.trim() ?? "";
  if (token.length > 0) {
    return fileWithToken(payload, token, options.fetcher ?? fetch);
  }
  return {
    ok: false,
    filed: false,
    mode: "unauthenticated",
    issueUrl: null,
    reason:
      "GitHub authentication is required to file the regression report (no `gh` login and no GITHUB_TOKEN set).",
    remediation:
      "Run `gh auth login` (recommended: uses your existing gh auth) or export GITHUB_TOKEN with repo issue permissions, then retry `prism epoch-regression --file`.",
    payload,
  };
}
