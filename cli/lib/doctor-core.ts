/** Shared Doctor CLI types, check builders, and redaction helpers. */
import { parseConfigBoolean } from "../../engine/config-service.js";
import {
  RPC_SECRET_ENV_KEYS,
  redactConfiguredSecrets,
  redactRpcText,
} from "../../engine/rpc-url.js";

type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  readonly name: string;
  readonly status: DoctorStatus;
  readonly message: string;
  /** True only when --fix actually repaired this check. */
  readonly fixed?: boolean;
  /** True when the issue is manual-only (never auto-fixed by --fix). */
  readonly manual?: boolean;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly version: string;
  readonly checks: ReadonlyArray<DoctorCheck>;
  readonly fixRequested?: boolean;
  readonly fixedCount?: number;
}

export interface DoctorOptions {
  fix?: boolean;
  json?: boolean;
  skipNetwork?: boolean;
}

interface DoctorCheckDraft {
  name: string;
  status: DoctorStatus;
  message: string;
  fixed?: boolean;
  manual?: boolean;
}

export function check(
  name: string,
  status: DoctorStatus,
  message: string,
  flags: { readonly fixed?: boolean; readonly manual?: boolean } = {},
): DoctorCheck {
  const draft: DoctorCheckDraft = { name, status, message };
  if (flags.fixed === true) draft.fixed = true;
  if (flags.manual === true) draft.manual = true;
  return draft;
}

// Unified boolean parsing (engine/config-service.ts): false/off/no/0/n = live;
// anything unrecognized falls back to the engine default (paper).
export function isPaperTrading(): boolean {
  return parseConfigBoolean(process.env.PAPER_TRADING ?? "") !== false;
}

interface RpcEnv {
  readonly primary: string;
  readonly helius: string;
  readonly fallback: string;
}

export function readRpcEnv(): RpcEnv {
  const fallbackParts = [
    process.env.SOLANA_RPC_FALLBACK_URL?.trim() ?? "",
    process.env.SOLANA_RPC_FALLBACK_URLS?.trim() ?? "",
  ].filter((part) => part !== "");
  return {
    primary: process.env.SOLANA_RPC_URL?.trim() ?? "",
    helius: process.env.HELIUS_API_KEY?.trim() ?? "",
    fallback: fallbackParts.join(","),
  };
}

const BARE_SECRET_ASSIGNMENT_RE =
  /\b(api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret)\s*=\s*[^\s,;"']+/gi;

export function redactDoctorText(text: string): string {
  // Exact configured URLs first (URL normalization lowercases hosts), then
  // URL-shape masking, then bare provider assignments such as
  // `invalid api-key=DEMO` that carry no URL for the parser to see.
  return redactRpcText(redactConfiguredSecrets(text, RPC_SECRET_ENV_KEYS)).replace(
    BARE_SECRET_ASSIGNMENT_RE,
    "$1=***",
  );
}
