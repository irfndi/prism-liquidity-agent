/**
 * prism (public web worker) — landing page, email/password sign in,
 * usage analytics dashboard. Self-contained (no external deps); D1-backed.
 */

import { readFormDataBody, readJsonObjectBody } from "../shared/http";
import {
  SIWS_CLOCK_SKEW_MS,
  SOLANA_MAINNET_CHAIN_ID,
  parseIsoTimestamp,
  parseSiwsMessage,
  verifyEd25519Signature,
} from "../api/lib/siws";

export interface Env {
  DB: D1Database;
  ENVIRONMENT?: string;
  ADMIN_EMAILS?: string;
  ADMIN_INVITE_SECRET?: string;
}

const encoder = new TextEncoder();

/**
 * Constant-time string comparison for secrets (password hashes, invite codes).
 *
 * WebCrypto has no portable `timingSafeEqual`, so both inputs are reduced to
 * fixed-length SHA-256 digests and compared with a branch-free XOR
 * accumulator. Hashing also equalizes length differences, which a plain
 * byte-compare would leak through early exit.
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [aDigest, bDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const aBytes = new Uint8Array(aDigest);
  const bBytes = new Uint8Array(bDigest);
  let diff = 0;
  for (let i = 0; i < aBytes.length; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/** Allowlisted admin emails, strictly from `ADMIN_EMAILS` (no code fallback). */
function adminEmails(env: Env): string[] {
  return (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hashPassword(password: string, saltHex: string): Promise<string> {
  const salt = new Uint8Array(saltHex.match(/../g)!.map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    key,
    256,
  );
  return Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

// Public install/quickstart assets replace raw.githubusercontent.com URLs.
// They are fetched from the repo's main branch, edge-cached for 5 minutes,
// and validated before serving so a proxy/error page can never reach
// `curl … | bash`.
const UPSTREAM_BASE = "https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main";
const UPSTREAM_TIMEOUT_MS = 5_000;
const ASSET_CACHE_SECONDS = 300;

interface UpstreamAsset {
  readonly path: string;
  readonly contentType: string;
}

const INSTALL_ASSET: UpstreamAsset = {
  path: "/scripts/install.sh",
  contentType: "text/plain; charset=utf-8",
};
const START_ASSET: UpstreamAsset = {
  path: "/START.md",
  contentType: "text/markdown; charset=utf-8",
};

/** Fetches an asset from main; null means "fail closed" for any reason. */
async function fetchUpstreamAsset(asset: UpstreamAsset): Promise<string | null> {
  try {
    const response = await fetch(`${UPSTREAM_BASE}${asset.path}`, {
      redirect: "follow",
      cf: { cacheTtl: ASSET_CACHE_SECONDS, cacheEverything: true },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    // Fatal UTF-8 decoding: `response.text()` would silently replace invalid
    // bytes with U+FFFD and serve modified content. Invalid UTF-8 must fail
    // closed like any other bad upstream body.
    const body = new TextDecoder("utf-8", { fatal: true }).decode(await response.arrayBuffer());
    return body.trim().length > 0 ? body : null;
  } catch {
    return null;
  }
}

const ASSET_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};

function assetErrorResponse(message: string): Response {
  return new Response(`${message}\n`, {
    status: 502,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...ASSET_SECURITY_HEADERS,
      "Cache-Control": "no-store",
    },
  });
}

async function serveUpstreamAsset(asset: UpstreamAsset, requireShebang: boolean, method: string): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method not allowed\n", {
      status: 405,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        ...ASSET_SECURITY_HEADERS,
        Allow: "GET, HEAD",
        "Cache-Control": "no-store",
      },
    });
  }
  const body = await fetchUpstreamAsset(asset);
  if (body === null) return assetErrorResponse("Asset temporarily unavailable");
  // Fail closed for `curl | bash`: only a real shell script may be served.
  if (requireShebang && !body.startsWith("#!/")) {
    return assetErrorResponse("Install script temporarily unavailable");
  }
  return new Response(method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": asset.contentType,
      ...ASSET_SECURITY_HEADERS,
      "Cache-Control": `public, max-age=${ASSET_CACHE_SECONDS}`,
    },
  });
}

async function maybeCleanupThrottle(env: Env): Promise<void> {
  // Opportunistic cleanup (~2%) so expired rows from rotated IPs don't accumulate.
  // Daily aggregate rows (key LIKE 'metric:%') are pruned by maybeRunRetention.
  if (Math.random() >= 0.02) return;
  try {
    await env.DB.prepare(
      `DELETE FROM web_throttle WHERE window_start < datetime('now', '-2 hours') AND key NOT LIKE 'metric:%'`,
    ).run();
  } catch {
    // Cleanup must never break a request.
  }
}

/**
 * Fixed-window rate limiter backed by the web_throttle D1 table.
 * Returns true when the action is allowed (and consumes one unit of budget).
 *
 * The increment-and-read is a single atomic upsert followed by a read, so
 * concurrent callers can never share one unit of budget: each request
 * increments first and then observes the current count. Fail-open on
 * web_throttle errors is deliberate — every authenticated/critical path also
 * requires the primary D1 read (user/session lookup), which fails closed, so
 * a database outage cannot be turned into an unthrottled credential check.
 */
async function rateLimit(env: Env, key: string, limit: number, windowSeconds: number): Promise<boolean> {
  let allowed: boolean;
  try {
    // Atomic increment-and-reset in one upsert so concurrent requests can't share budget.
    await env.DB.prepare(
      `INSERT INTO web_throttle (key, count, window_start) VALUES (?1, 1, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN web_throttle.window_start < datetime('now', ?2) THEN 1 ELSE web_throttle.count + 1 END,
         window_start = CASE WHEN web_throttle.window_start < datetime('now', ?2) THEN datetime('now') ELSE web_throttle.window_start END`,
    )
      .bind(key, `-${windowSeconds} seconds`)
      .run();
    const row = await env.DB.prepare(`SELECT count FROM web_throttle WHERE key = ?`)
      .bind(key)
      .first<{ count: number }>();
    allowed = (row?.count ?? 1) <= limit;
  } catch {
    return true;
  }
  await maybeCleanupThrottle(env);
  return allowed;
}

/**
 * Counts login-path rejections from the per-IP limiter as one bounded daily
 * aggregate row instead of one `web_events` row per rejected request. The
 * dashboard includes the sum in its login-success-rate denominator.
 */
async function recordLoginThrottled(env: Env): Promise<void> {
  try {
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      `INSERT INTO web_throttle (key, count, window_start) VALUES (?, 1, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET count = count + 1`,
    )
      .bind(`metric:login_throttled:${day}`)
      .run();
  } catch {
    // Analytics must never break auth.
  }
}

/**
 * Bounded opportunistic retention (~2% of tracked events) so the shared
 * prism-db never grows without bound: expired sessions and wallet nonces are
 * useless immediately, web_events are analytics with a fixed 180-day window,
 * and daily throttle aggregates live for 30 days.
 */
async function maybeRunRetention(env: Env): Promise<void> {
  if (Math.random() >= 0.02) return;
  try {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM web_sessions WHERE expires_at <= datetime('now')`),
      env.DB.prepare(`DELETE FROM web_wallet_nonces WHERE expires_at_ms <= ?`).bind(Date.now()),
      env.DB.prepare(`DELETE FROM web_events WHERE created_at < datetime('now', '-180 days')`),
      env.DB.prepare(
        `DELETE FROM web_throttle WHERE key LIKE 'metric:%' AND window_start < datetime('now', '-30 days')`,
      ),
    ]);
  } catch {
    // Retention must never break a request (e.g. a table from a pending migration).
  }
}

/** True when this IP already logged a page_view for `path` in the last 15 minutes. */
async function recentlyViewed(env: Env, path: string, ip: string): Promise<boolean> {
  const key = `view:${path}:${ip}`;
  try {
    const row = await env.DB.prepare(`SELECT window_start FROM web_throttle WHERE key = ?`)
      .bind(key)
      .first<{ window_start: string }>();
    const now = Math.floor(Date.now() / 1000);
    if (row && now - Math.floor(new Date(row.window_start + "Z").getTime() / 1000) < 900) {
      return true;
    }
    await env.DB.prepare(
      `INSERT INTO web_throttle (key, count, window_start) VALUES (?, 0, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET window_start = datetime('now')`,
    )
      .bind(key)
      .run();
  } catch {
    return false;
  }
  await maybeCleanupThrottle(env);
  return false;
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

const CSS = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background: #0a0e1a; color: #e6ebf4; }
a { color: #7dd3fc; }
.wrap { max-width: 960px; margin: 0 auto; padding: 0 20px; }
nav { display: flex; justify-content: space-between; align-items: center; padding: 18px 0; }
.brand { font-weight: 800; font-size: 20px; color: #fff; text-decoration: none; }
.brand span { color: #7dd3fc; }
.btn { display: inline-block; background: #38bdf8; color: #06202e; font-weight: 700; padding: 10px 20px; border-radius: 8px; text-decoration: none; border: 0; cursor: pointer; font-size: 15px; }
.btn.secondary { background: transparent; color: #7dd3fc; border: 1px solid #334155; }
.hero { padding: 90px 0 60px; text-align: center; }
.hero h1 { font-size: 46px; margin: 0 0 16px; line-height: 1.1; }
.hero p { font-size: 19px; color: #94a3b8; max-width: 640px; margin: 0 auto 28px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; padding: 30px 0 70px; }
.card { background: #111827; border: 1px solid #1f2937; border-radius: 12px; padding: 22px; }
.card h3 { margin: 0 0 8px; font-size: 17px; }
.card p { margin: 0; color: #94a3b8; font-size: 14px; line-height: 1.5; }
.stat { font-size: 34px; font-weight: 800; }
form { max-width: 360px; margin: 60px auto; background: #111827; border: 1px solid #1f2937; border-radius: 12px; padding: 28px; }
form h1 { font-size: 22px; margin: 0 0 18px; }
label { display: block; font-size: 13px; color: #94a3b8; margin: 12px 0 4px; }
input { width: 100%; padding: 10px; border-radius: 8px; border: 1px solid #334155; background: #0a0e1a; color: #e6ebf4; font-size: 16px; }
:focus-visible { outline: 2px solid #7dd3fc; outline-offset: 2px; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.skip { position: absolute; left: 8px; top: -48px; padding: 8px 14px; background: #38bdf8; color: #06202e; font-weight: 700; border-radius: 6px; z-index: 10; transition: top 0.15s; }
.skip:focus { top: 8px; }
.error { color: #f87171; font-size: 14px; margin-top: 10px; }
@media (max-width: 480px) {
  .hero { padding: 48px 0 40px; }
  .hero h1 { font-size: 30px; }
  .hero p { font-size: 16px; }
  form { margin: 24px auto; }
}
table { width: 100%; border-collapse: collapse; margin: 20px 0 60px; font-size: 14px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #1f2937; }
th { color: #94a3b8; font-weight: 600; }
.bar { background: #38bdf8; height: 14px; border-radius: 3px; min-width: 2px; }
h2.section { margin: 34px 0 12px; font-size: 19px; }
.muted { color: #94a3b8; font-size: 13px; }
`;

const WALLET_JS = `
(function () {
  var button = document.getElementById("connect-wallet");
  var status = document.getElementById("wallet-status");
  if (!button || !status) return;

  function setStatus(message, isError) {
    status.textContent = message;
    status.classList.toggle("error", !!isError);
  }

  function encodeBase58(bytes) {
    var alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    var zeros = 0;
    while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
    var value = 0n;
    for (var i = 0; i < bytes.length; i += 1) value = value * 256n + BigInt(bytes[i]);
    var encoded = "";
    while (value > 0n) {
      encoded = alphabet[Number(value % 58n)] + encoded;
      value /= 58n;
    }
    return "1".repeat(zeros) + encoded;
  }

  async function postJson(path, body) {
    var response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {})
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(data.error_description || data.error || "Request failed (" + response.status + ")");
    return data;
  }

  button.addEventListener("click", async function () {
    button.disabled = true;
    setStatus("Open your Solana wallet to continue…", false);
    try {
      var provider = (window.phantom && window.phantom.solana) || window.solana;
      if (!provider || !provider.connect || !provider.signMessage) {
        throw new Error("No compatible Solana wallet found. Install Phantom or another wallet that supports signMessage.");
      }
      var nonce = await postJson("/auth/wallet/nonce", {});
      var connection = await provider.connect();
      var publicKey = provider.publicKey || (connection && connection.publicKey);
      if (!publicKey) throw new Error("Wallet did not return a public key.");
      var address = publicKey.toString();
      var message = [
        nonce.domain + " wants you to sign in with your Solana account:",
        address,
        "",
        "Sign in to Prism.",
        "",
        "URI: " + nonce.uri,
        "Version: 1",
        "Chain ID: " + nonce.chainId,
        "Nonce: " + nonce.nonce,
        "Issued At: " + nonce.issuedAt,
        "Expiration Time: " + nonce.expiresAt
      ].join("\\n");
      var encoded = new TextEncoder().encode(message);
      var signed = await provider.signMessage(encoded, "utf8");
      var signatureBytes = signed instanceof Uint8Array ? signed : signed.signature;
      if (!signatureBytes) throw new Error("Wallet did not return a signature.");
      var signature = encodeBase58(new Uint8Array(signatureBytes));
      var linked = await postJson("/auth/wallet/verify", { message: message, signature: signature });
      setStatus("Wallet linked: " + linked.subjectPubkey, false);
      window.setTimeout(function () { window.location.reload(); }, 600);
    } catch (error) {
      setStatus(error && error.message ? error.message : "Wallet linking failed.", true);
    } finally {
      button.disabled = false;
    }
  });

  document.addEventListener("click", async function (event) {
    var target = event.target;
    if (!target || !target.matches || !target.matches("[data-revoke-session]")) return;
    var sessionId = target.getAttribute("data-revoke-session");
    if (!sessionId) return;
    if (!window.confirm("Revoke this CLI/cloud session? The device will need to sign in again.")) return;
    target.disabled = true;
    setStatus("Revoking CLI/cloud session…", false);
    try {
      await postJson("/edge/sessions/revoke", { sessionId: sessionId });
      setStatus("Session revoked.", false);
      window.setTimeout(function () { window.location.reload(); }, 500);
    } catch (error) {
      setStatus(error && error.message ? error.message : "Session revocation failed.", true);
      target.disabled = false;
    }
  });
})();
`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Prism</title><style>${CSS}</style></head><body><a class="skip" href="#main">Skip to content</a><div class="wrap">${body}</div></body></html>`;
}

function nav(authed: boolean): string {
  const right = authed
    ? `<a class="btn secondary" href="/dashboard">Dashboard</a> <a class="btn secondary" href="/logout">Sign out</a>`
    : `<a class="btn secondary" href="/login">Sign in</a> <a class="btn" href="/signup">Get started</a>`;
  return `<header><nav aria-label="Main"><a class="brand" href="/">Prism<span>.</span></a><div>${right}</div></nav></header>`;
}

const LANDING = `
<div class="hero">
  <h1>Autonomous liquidity<br>for Solana DLMM.</h1>
  <p>Prism is an autonomous market-making engine for Meteora DLMM pools. Run proven strategies with a local, non-custodial CLI — your keys never leave your machine.</p>
  <a class="btn" href="/signup">Create free account</a>
  <p class="muted" style="margin-top:14px">Start in paper-trading mode — no capital at risk.</p>
</div>
<div class="grid">
  <div class="card"><h3>Proven strategies</h3><p>Battle-tested liquidity strategies for DLMM bins — tight ranges, wide ranges, single-sided deposits — verified against historical pool data before they ship.</p></div>
  <div class="card"><h3>Strategy marketplace (planned)</h3><p>Browse strategies from other operators, or publish your own and earn a share of the profits they make. On the roadmap after beta.</p></div>
  <div class="card"><h3>Copy trading (planned)</h3><p>Mirror top operators automatically. On the roadmap: non-custodial, with your keys staying on your machine.</p></div>
  <div class="card"><h3>Public leaderboard (planned)</h3><p>Strategies and operators ranked on realized performance. On the roadmap, so you can see who delivers before you copy them.</p></div>
  <div class="card"><h3>Safety first</h3><p>In supervised mode, entries and rebalances wait for your manual approval; the default autonomous mode trades within the engine's risk gates, and circuit breakers halt the agent on drawdowns or compromised tokens. Exits and capital-protection actions always run.</p></div>
  <div class="card"><h3>Account dashboard</h3><p>See your Prism account and website activity in one place. Agent scan, position, and performance analytics arrive once the CLI links to your account. The engine runs locally and works offline.</p></div>
</div>
<h2 class="section" style="text-align:center">How it works</h2>
<div class="grid" style="padding-top:12px">
  <div class="card"><h3>1. Create a free account</h3><p>Sign up with an email — no wallet connection or deposit required.</p></div>
  <div class="card"><h3>2. Run the engine locally</h3><p>Install the CLI on your own box and start in paper-trading mode to test strategies risk-free.</p></div>
  <div class="card"><h3>3. Copy or publish (planned)</h3><p>Mirroring leaderboard strategies and publishing your own are planned for after beta.</p></div>
</div>
<p class="muted" style="text-align:center;padding-bottom:40px">Early access — free while in beta. Fees and profit sharing arrive with the strategy marketplace.</p>
`;

function authForm(mode: "login" | "signup", error?: string, email?: string, notice?: string): string {
  const isLogin = mode === "login";
  const emailAttr = email ? ` value="${escapeHtml(email)}"` : "";
  return page(isLogin ? "Sign in" : "Create account", `
${nav(false)}
<main id="main">
<form method="post" action="/${mode}">
  <h1>${isLogin ? "Sign in to Prism" : "Create your account"}</h1>
  <label for="email">Email</label>
  <input id="email" name="email" type="email" required autocomplete="email"${error ? ` aria-invalid="true" aria-describedby="form-error"` : ""}${emailAttr}>
  <label for="password">Password${isLogin ? "" : " (min 8 chars)"}</label>
  <input id="password" name="password" type="password" required autocomplete="${isLogin ? "current-password" : "new-password"}"${error ? ` aria-invalid="true" aria-describedby="form-error"` : ""}>
  ${isLogin ? "" : `<label for="invite">Invite code (only for founder accounts)</label>
  <input id="invite" name="invite" type="password" autocomplete="off">`}
  ${notice ? `<p class="muted" role="status" id="form-notice">${escapeHtml(notice)}</p>` : ""}
  ${error ? `<p class="error" role="alert" id="form-error">${error}</p>` : ""}
  <div style="margin-top:18px"><button class="btn" type="submit">${isLogin ? "Sign in" : "Sign up"}</button></div>
  <p class="muted" style="margin-top:14px">${isLogin ? `No account? <a href="/signup">Sign up</a>` : `Have an account? <a href="/login">Sign in</a>`}</p>
</form>
</main>`);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

interface SessionUser {
  id: string;
  email: string;
  isFounder: boolean;
}

async function getSessionUser(env: Env, request: Request): Promise<SessionUser | null> {
  const cookie = request.headers.get("Cookie") ?? "";
  const match = cookie.match(/prism_session=([a-f0-9]{64})/);
  const token = match?.[1];
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.is_founder FROM web_sessions s JOIN web_users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > datetime('now')`,
  )
    .bind(tokenHash)
    .first<{ id: string; email: string; is_founder: number }>();
  if (!row) return null;
  return { id: row.id, email: row.email, isFounder: row.is_founder === 1 };
}

async function trackEvent(env: Env, kind: string, userId: string | null, request: Request): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO web_events (id, kind, user_id, path, created_at) VALUES (?, ?, ?, ?, datetime('now'))`,
    )
      .bind(randomHex(16), kind, userId, new URL(request.url).pathname)
      .run();
  } catch {
    // analytics must never break the page
  }
  await maybeRunRetention(env);
}

function bars(rows: { day: string; n: number }[]): string {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return rows
    .map(
      (r) =>
        `<tr><td>${r.day}</td><td>${r.n}</td><td style="width:60%"><div class="bar" aria-hidden="true" style="width:${Math.max(2, Math.round((r.n / max) * 100))}%"></div></td></tr>`,
    )
    .join("");
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—";
}

/**
 * Aggregate analytics require BOTH the operator allowlist and the persisted
 * invite-verified founder flag, so allowlisting an address that registered
 * before the operator added it cannot retroactively grant admin access.
 */
function isAdmin(env: Env, user: SessionUser): boolean {
  return user.isFounder && adminEmails(env).includes(user.email.toLowerCase());
}

type AuthMode = "login" | "signup";

/** Dummy salt used to spend the same PBKDF2 work for unknown emails. */
const DUMMY_PASSWORD_SALT = "0".repeat(32);

interface UserRow {
  id: string;
  password_hash: string;
  salt: string;
}

async function findUserByEmail(env: Env, email: string): Promise<UserRow | null> {
  return env.DB.prepare(`SELECT id, password_hash, salt FROM web_users WHERE email = ?`)
    .bind(email)
    .first<UserRow>();
}

/** HTML response for module-level helpers (no-store, security headers). */
function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
    },
  });
}

function isCrossSiteSubmission(request: Request, url: URL): boolean {
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  const origin = request.headers.get("Origin");
  let originHost: string | null = null;
  if (origin !== null) {
    try {
      originHost = new URL(origin).host;
    } catch {
      // Valid serialized opaque origin ("null") or a malformed header: treat
      // it as cross-site instead of letting URL parsing turn it into a 500.
      return true;
    }
  }
  return (
    (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "same-site" && fetchSite !== "none") ||
    (originHost !== null && originHost !== url.host)
  );
}

/**
 * True when a top-level navigation is provably same-origin.
 *
 * `/logout` deletes the session on GET, so a link followed from another site
 * must not sign the user out when Fetch Metadata is missing. Prefer
 * `Sec-Fetch-Site`; fall back to the `Referer` host; refuse when neither
 * header proves same-origin.
 */
function isSameOriginNavigation(request: Request, url: URL): boolean {
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null) {
    return fetchSite === "same-origin" || fetchSite === "same-site" || fetchSite === "none";
  }
  const referer = request.headers.get("Referer");
  if (referer === null) return false;
  try {
    return new URL(referer).host === url.host;
  } catch {
    return false;
  }
}

interface LinkedWallet {
  pubkey: string;
  created_at: string;
}

type LinkedWalletState =
  | { readonly kind: "linked"; readonly wallet: LinkedWallet }
  | { readonly kind: "none" }
  | { readonly kind: "unavailable" };

async function getLinkedWallet(env: Env, userId: string): Promise<LinkedWalletState> {
  try {
    const wallet = await env.DB.prepare(`SELECT pubkey, created_at FROM web_wallets WHERE user_id = ?`)
      .bind(userId)
      .first<LinkedWallet>();
    return wallet === null ? { kind: "none" } : { kind: "linked", wallet };
  } catch {
    return { kind: "unavailable" };
  }
}

function shortPubkey(pubkey: string): string {
  return pubkey.length > 16 ? `${pubkey.slice(0, 6)}…${pubkey.slice(-6)}` : pubkey;
}

interface EdgeSessionRow {
  id: string;
  label: string | null;
  scopes_json: string;
  created_at: string;
  expires_at: string;
}

type EdgeSessionList =
  | { readonly kind: "ok"; readonly sessions: EdgeSessionRow[] }
  | { readonly kind: "unavailable" };

async function getActiveEdgeSessions(env: Env, pubkey: string): Promise<EdgeSessionList> {
  try {
    const rows = await env.DB.prepare(
      `SELECT id, label, scopes_json, created_at, expires_at
       FROM auth_sessions
       WHERE subject_pubkey = ? AND revoked_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC LIMIT 5`,
    )
      .bind(pubkey, new Date().toISOString())
      .all<EdgeSessionRow>();
    return { kind: "ok", sessions: rows.results ?? [] };
  } catch {
    // The web-only local migration set does not create the API auth tables;
    // dashboard identity linking must degrade to a retry state rather than
    // claim there are no active sessions (which would hide revocation).
    return { kind: "unavailable" };
  }
}

function sessionScopes(scopesJson: string): string {
  try {
    const parsed: unknown = JSON.parse(scopesJson);
    if (!Array.isArray(parsed)) return "—";
    const scopes = parsed.filter((scope): scope is string => typeof scope === "string");
    return scopes.length > 0 ? scopes.join(", ") : "—";
  } catch {
    return "—";
  }
}

function edgeSessionsHtml(sessions: EdgeSessionRow[]): string {
  if (sessions.length === 0) {
    return `<p class="muted">No active CLI/cloud sessions yet. Run <code>prism login --device --api-url https://prism-api.irfndi.workers.dev</code> and approve it with this wallet.</p>`;
  }
  const rows = sessions
    .map((session) => {
      const label = session.label ?? "edge-session";
      const scopes = sessionScopes(session.scopes_json);
      const expires = session.expires_at.slice(0, 10);
      return `<tr><td>${escapeHtml(label)}</td><td><code>${escapeHtml(session.id)}</code></td><td>${escapeHtml(scopes)}</td><td>${escapeHtml(expires)}</td><td><button class="btn secondary" type="button" data-revoke-session="${escapeHtml(session.id)}">Revoke</button></td></tr>`;
    })
    .join("");
  return `<p>${sessions.length} active CLI/cloud session${sessions.length === 1 ? "" : "s"}</p>
  <table><tr><th>Label</th><th>Session</th><th>Access</th><th>Expires</th><th></th></tr>${rows}</table>`;
}

async function walletSection(env: Env, user: SessionUser): Promise<string> {
  const lookup = await getLinkedWallet(env, user.id);
  let status: string;
  let label = "Connect wallet";
  let buttonDisabled = false;
  let cliStatus: string;
  if (lookup.kind === "unavailable") {
    status = "Linked wallet status is temporarily unavailable. Refresh to retry.";
    label = "Wallet linking unavailable";
    buttonDisabled = true;
    cliStatus = `<p class="muted">CLI/cloud session list is temporarily unavailable. Refresh to retry.</p>`;
  } else if (lookup.kind === "none") {
    status = "No wallet linked yet.";
    cliStatus = `<p class="muted">Link a wallet to see CLI and cloud sessions for the same Solana identity.</p>`;
  } else {
    const wallet = lookup.wallet;
    status = `Linked wallet: ${escapeHtml(shortPubkey(wallet.pubkey))} · since ${escapeHtml(wallet.created_at.slice(0, 10))}`;
    label = "Replace linked wallet";
    const sessions = await getActiveEdgeSessions(env, wallet.pubkey);
    cliStatus =
      sessions.kind === "unavailable"
        ? `<p class="muted">CLI/cloud session list is temporarily unavailable. Refresh to retry.</p>`
        : edgeSessionsHtml(sessions.sessions);
  }
  return `
<h2 class="section">Solana wallet</h2>
<div class="card" style="margin-bottom:28px">
  <h3>Non-custodial identity link</h3>
  <p id="wallet-status" aria-live="polite">${status}</p>
  <p><button class="btn secondary" id="connect-wallet" type="button"${buttonDisabled ? " disabled" : ""}>${label}</button></p>
  <p class="muted">Uses Sign-In With Solana to prove wallet ownership. Prism stores only the public key binding, never your private keys, and no API bearer token is created.</p>
  <h3 style="margin-top:18px">CLI and cloud access</h3>
  ${cliStatus}
</div>
<script src="/wallet.js" defer></script>
`;
}

async function myDashboard(env: Env, user: SessionUser): Promise<string> {
  const window = `date(created_at) >= date('now', '-13 days') AND user_id = ?`;
  const [myEvents, myLogins, myViews, myActivity, memberSince] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM web_events WHERE user_id = ?`).bind(user.id).first<{ n: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM web_events WHERE kind='login' AND ${window}`).bind(user.id).first<{ n: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM web_events WHERE kind='page_view' AND ${window}`).bind(user.id).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT date(created_at) AS day, COUNT(*) AS n FROM web_events WHERE ${window} GROUP BY day ORDER BY day DESC LIMIT 14`,
    )
      .bind(user.id)
      .all<{ day: string; n: number }>(),
    env.DB.prepare(`SELECT created_at FROM web_users WHERE id = ?`).bind(user.id).first<{ created_at: string }>(),
  ]);
  const body = `
${nav(true)}
<main id="main">
<h1 style="margin-top:30px">Your usage</h1>
<p class="muted">Signed in as ${escapeHtml(user.email)} · member since ${escapeHtml(memberSince?.created_at?.slice(0, 10) ?? "—")} · all dates UTC</p>
${await walletSection(env, user)}
<div class="grid" style="padding-bottom:10px">
  <div class="card"><div class="stat">${myEvents?.n ?? 0}</div><p>Your events (all time)</p></div>
  <div class="card"><div class="stat">${myLogins?.n ?? 0}</div><p>Your logins (14d)</p></div>
  <div class="card"><div class="stat">${myViews?.n ?? 0}</div><p>Your page views (14d)</p></div>
</div>
<h2 class="section">Your activity per day</h2>
<table><tr><th>Day</th><th>Events</th><th></th></tr>${bars(myActivity.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</table>
<p class="muted" style="padding-bottom:40px">Agent scan and position analytics arrive here once the CLI links to your account.</p>
</main>
`;
  return page("Dashboard", body);
}

async function dashboard(env: Env, user: SessionUser): Promise<string> {
  if (!isAdmin(env, user)) return myDashboard(env, user);
  const window = `date(created_at) >= date('now', '-13 days')`;
  // Rejected login attempts must never count as activity: `login_failed` and
  // `login_rate_limited` carry the target account's user_id, so an attacker's
  // wrong-password loop would otherwise mark an inactive account as active.
  const authenticated = `kind NOT IN ('login_failed', 'login_rate_limited')`;
  const [web_users, signups, logins, views, active, activeToday, active7d, funnel, topPages, myEvents, loginThrottled] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM web_users`).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT date(created_at) AS day, COUNT(*) AS n FROM web_users WHERE ${window} GROUP BY day ORDER BY day DESC LIMIT 14`,
    ).all<{ day: string; n: number }>(),
    env.DB.prepare(
      `SELECT date(created_at) AS day, COUNT(*) AS n FROM web_events WHERE kind='login' AND ${window} GROUP BY day ORDER BY day DESC LIMIT 14`,
    ).all<{ day: string; n: number }>(),
    env.DB.prepare(
      `SELECT date(created_at) AS day, COUNT(*) AS n FROM web_events WHERE kind='page_view' AND ${window} GROUP BY day ORDER BY day DESC LIMIT 14`,
    ).all<{ day: string; n: number }>(),
    env.DB.prepare(
      `SELECT date(created_at) AS day, COUNT(DISTINCT user_id) AS n FROM web_events WHERE user_id IS NOT NULL AND ${authenticated} AND ${window} GROUP BY day ORDER BY day DESC LIMIT 14`,
    ).all<{ day: string; n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT user_id) AS n FROM web_events WHERE user_id IS NOT NULL AND ${authenticated} AND date(created_at) = date('now')`,
    ).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT user_id) AS n FROM web_events WHERE user_id IS NOT NULL AND ${authenticated} AND date(created_at) >= date('now', '-6 days')`,
    ).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT
         SUM(CASE WHEN kind='page_view' AND path='/' THEN 1 ELSE 0 END) AS landing,
         SUM(CASE WHEN kind='page_view' AND path='/signup' THEN 1 ELSE 0 END) AS signup_views,
         SUM(CASE WHEN kind='login' THEN 1 ELSE 0 END) AS logins,
         SUM(CASE WHEN kind='login_failed' OR kind='login_rate_limited' THEN 1 ELSE 0 END) AS login_failed
       FROM web_events WHERE ${window}`,
    ).first<{ landing: number | null; signup_views: number | null; logins: number | null; login_failed: number | null }>(),
    env.DB.prepare(
      `SELECT path, COUNT(*) AS n FROM web_events WHERE kind='page_view' AND ${window} GROUP BY path ORDER BY n DESC LIMIT 10`,
    ).all<{ path: string; n: number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM web_events WHERE user_id = ?`).bind(user.id).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(count), 0) AS n FROM web_throttle
       WHERE key LIKE 'metric:login_throttled:%' AND date(window_start) >= date('now', '-13 days')`,
    ).first<{ n: number }>(),
  ]);
  const signups14 = signups.results.reduce((a, r) => a + r.n, 0);
  const logins14 = logins.results.reduce((a, r) => a + r.n, 0);
  const landing = funnel?.landing ?? 0;
  const signupViews = funnel?.signup_views ?? 0;
  const loginFailed = funnel?.login_failed ?? 0;
  // IP-throttled login rejections are recorded as a bounded daily aggregate,
  // not a web_events row, and still belong in the success-rate denominator.
  const loginTotal = logins14 + loginFailed + (loginThrottled?.n ?? 0);
  const funnelRows = [
    ["Landing page views", String(landing), ""],
    ["Signup form views", String(signupViews), `${pct(signupViews, landing)} of landing`],
    ["Signups", String(signups14), `${pct(signups14, landing)} of landing`],
    ["Logins", String(logins14), ""],
  ]
    .map((r) => `<tr><td>${r[0]}</td><td>${r[1]}</td><td class="muted">${r[2]}</td></tr>`)
    .join("");
  const topRows =
    topPages.results.map((r) => `<tr><td>${escapeHtml(r.path)}</td><td>${r.n}</td></tr>`).join("") ||
    `<tr><td colspan="2" class="muted">No data yet</td></tr>`;
  const body = `
${nav(true)}
<main id="main">
<h1 style="margin-top:30px">Usage analytics</h1>
<p class="muted">Signed in as ${escapeHtml(user.email)} · all dates UTC</p>
${await walletSection(env, user)}
<div class="grid" style="padding-bottom:10px">
  <div class="card"><div class="stat">${web_users?.n ?? 0}</div><p>Total accounts</p></div>
  <div class="card"><div class="stat">${activeToday?.n ?? 0}</div><p>Active users today</p></div>
  <div class="card"><div class="stat">${active7d?.n ?? 0}</div><p>Active users (7d)</p></div>
  <div class="card"><div class="stat">${signups14}</div><p>Signups (14d)</p></div>
  <div class="card"><div class="stat">${logins14}</div><p>Logins (14d)</p></div>
  <div class="card"><div class="stat">${pct(logins14, loginTotal)}</div><p>Login success rate (14d)</p></div>
</div>
<h2 class="section">Signup funnel (14d)</h2>
<table><thead><tr><th scope="col">Step</th><th scope="col">Count</th><th scope="col">Conversion</th></tr></thead><tbody>${funnelRows}</tbody></table>
<h2 class="section">Active users per day</h2>
<table><thead><tr><th scope="col">Day</th><th scope="col">Count</th><th scope="col"><span class="sr-only">Chart</span></th></tr></thead><tbody>${bars(active.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</tbody></table>
<h2 class="section">Signups per day</h2>
<table><thead><tr><th scope="col">Day</th><th scope="col">Count</th><th scope="col"><span class="sr-only">Chart</span></th></tr></thead><tbody>${bars(signups.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</tbody></table>
<h2 class="section">Logins per day</h2>
<table><thead><tr><th scope="col">Day</th><th scope="col">Count</th><th scope="col"><span class="sr-only">Chart</span></th></tr></thead><tbody>${bars(logins.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</tbody></table>
<h2 class="section">Page views per day</h2>
<table><thead><tr><th scope="col">Day</th><th scope="col">Count</th><th scope="col"><span class="sr-only">Chart</span></th></tr></thead><tbody>${bars(views.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</tbody></table>
<h2 class="section">Top pages (14d)</h2>
<table><thead><tr><th scope="col">Path</th><th scope="col">Views</th></tr></thead><tbody>${topRows}</tbody></table>
<p class="muted" style="padding-bottom:40px">Your activity: ${myEvents?.n ?? 0} events recorded for your account.</p>
</main>
`;
  return page("Dashboard", body);
}

function cookieHeader(token: string, maxAge: number): string {
  return `prism_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

interface WalletNonceRecord {
  nonce: string;
  userId: string;
  domain: string;
  uri: string;
  chainId: string;
  issuedAt: string;
  expiresAtMs: number;
}

interface WalletNonceRow {
  nonce?: unknown;
  user_id?: unknown;
  domain?: unknown;
  uri?: unknown;
  chain_id?: unknown;
  issued_at?: unknown;
  expires_at_ms?: unknown;
}

function mapWalletNonceRow(row: WalletNonceRow): WalletNonceRecord | null {
  if (
    typeof row.nonce !== "string" ||
    typeof row.user_id !== "string" ||
    typeof row.domain !== "string" ||
    typeof row.uri !== "string" ||
    typeof row.chain_id !== "string" ||
    typeof row.issued_at !== "string" ||
    typeof row.expires_at_ms !== "number" ||
    !Number.isFinite(row.expires_at_ms)
  ) {
    return null;
  }
  return {
    nonce: row.nonce,
    userId: row.user_id,
    domain: row.domain,
    uri: row.uri,
    chainId: row.chain_id,
    issuedAt: row.issued_at,
    expiresAtMs: row.expires_at_ms,
  };
}

async function issueWalletNonce(env: Env, userId: string, url: URL): Promise<WalletNonceRecord | null> {
  const nowMs = Date.now();
  const record: WalletNonceRecord = {
    nonce: randomHex(24),
    userId,
    domain: url.host,
    uri: url.origin,
    chainId: SOLANA_MAINNET_CHAIN_ID,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAtMs: nowMs + 60_000,
  };
  try {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM web_wallet_nonces WHERE expires_at_ms <= ?`).bind(nowMs),
      env.DB.prepare(
        `INSERT INTO web_wallet_nonces (nonce, user_id, domain, uri, chain_id, issued_at, expires_at_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        record.nonce,
        record.userId,
        record.domain,
        record.uri,
        record.chainId,
        record.issuedAt,
        record.expiresAtMs,
        new Date(nowMs).toISOString(),
      ),
    ]);
    return record;
  } catch {
    return null;
  }
}

type WalletNonceConsume =
  | { readonly kind: "ok"; readonly record: WalletNonceRecord }
  | { readonly kind: "missing" }
  | { readonly kind: "error" };

async function consumeWalletNonce(env: Env, userId: string, nonce: string): Promise<WalletNonceConsume> {
  let row: WalletNonceRow | null;
  try {
    row = await env.DB.prepare(
      `DELETE FROM web_wallet_nonces
       WHERE nonce = ? AND user_id = ?
       RETURNING nonce, user_id, domain, uri, chain_id, issued_at, expires_at_ms`,
    )
      .bind(nonce, userId)
      .first<WalletNonceRow>();
  } catch {
    // A store failure is not a bad nonce: keep it a 5xx so callers can retry
    // instead of re-prompting the wallet with a misleading 401.
    return { kind: "error" };
  }
  if (row === null) return { kind: "missing" };
  const record = mapWalletNonceRow(row);
  if (record === null || record.expiresAtMs <= Date.now()) return { kind: "missing" };
  return { kind: "ok", record };
}

type WalletProofResult =
  | { ok: true; subjectPubkey: string }
  | { ok: false; status: 400 | 401 | 500; error: string };

async function verifyWalletProof(
  env: Env,
  userId: string,
  message: string,
  signature: string,
  url: URL,
): Promise<WalletProofResult> {
  const parsed = parseSiwsMessage(message);
  if (!parsed.ok) return { ok: false, status: 401, error: parsed.error };
  const fields = parsed.fields;
  const consumed = await consumeWalletNonce(env, userId, fields.nonce);
  if (consumed.kind === "error") {
    return { ok: false, status: 500, error: "nonce_store_unavailable" };
  }
  if (consumed.kind === "missing") {
    return { ok: false, status: 401, error: "invalid_or_expired_nonce" };
  }
  const nonceRecord = consumed.record;
  const nowMs = Date.now();
  if (
    fields.domain !== url.host ||
    nonceRecord.domain !== url.host ||
    fields.domain !== nonceRecord.domain
  ) {
    return { ok: false, status: 401, error: "domain_mismatch" };
  }
  if (fields.uri !== url.origin || nonceRecord.uri !== url.origin || fields.uri !== nonceRecord.uri) {
    return { ok: false, status: 401, error: "uri_mismatch" };
  }
  if (fields.chainId !== nonceRecord.chainId || fields.chainId !== SOLANA_MAINNET_CHAIN_ID) {
    return { ok: false, status: 401, error: "chain_id_mismatch" };
  }
  if (fields.issuedAt !== nonceRecord.issuedAt) {
    return { ok: false, status: 401, error: "issued_at_mismatch" };
  }
  const issuedAtMs = parseIsoTimestamp(fields.issuedAt);
  if (issuedAtMs === null) return { ok: false, status: 401, error: "invalid_issued_at" };
  if (issuedAtMs > nowMs + SIWS_CLOCK_SKEW_MS) {
    return { ok: false, status: 401, error: "issued_at_in_future" };
  }
  if (fields.expirationTime === undefined) {
    return { ok: false, status: 401, error: "expiration_time_required" };
  }
  const expirationMs = parseIsoTimestamp(fields.expirationTime);
  if (expirationMs === null) return { ok: false, status: 401, error: "invalid_expiration_time" };
  if (expirationMs <= nowMs) return { ok: false, status: 401, error: "expired_timestamp" };
  if (expirationMs > nonceRecord.expiresAtMs + SIWS_CLOCK_SKEW_MS) {
    return { ok: false, status: 401, error: "expiration_out_of_bounds" };
  }
  if (fields.notBefore !== undefined) {
    const notBeforeMs = parseIsoTimestamp(fields.notBefore);
    if (notBeforeMs === null) return { ok: false, status: 401, error: "invalid_not_before" };
    if (nowMs < notBeforeMs) return { ok: false, status: 401, error: "not_yet_valid" };
  }
  if (!(await verifyEd25519Signature(fields.address, message, signature))) {
    return { ok: false, status: 401, error: "invalid_signature" };
  }
  return { ok: true, subjectPubkey: fields.address };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch {
      return new Response("Internal error\n", {
        status: 500,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    }
  },
} satisfies ExportedHandler<Env>;

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const html = (s: string, init?: ResponseInit) =>
      new Response(s, {
        ...init,
        headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS, ...(init?.headers ?? {}) },
      });

    // Public install/quickstart URLs: no session lookup and no D1 writes, so
    // a hosted `curl … | bash` never grows the shared prism-db.
    if (url.pathname === "/install.sh" || url.pathname === "/START.md") {
      const install = url.pathname === "/install.sh";
      return serveUpstreamAsset(install ? INSTALL_ASSET : START_ASSET, install, request.method);
    }

    const user = await getSessionUser(env, request);

    if (url.pathname === "/wallet.js" && request.method === "GET") {
      return new Response(WALLET_JS, {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
          ...SECURITY_HEADERS,
        },
      });
    }

    if (url.pathname === "/auth/wallet/nonce" || url.pathname === "/auth/wallet/verify") {
      if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
      if (!user) return jsonResponse({ error: "sign_in_required" }, 401);
      if (isCrossSiteSubmission(request, url)) return jsonResponse({ error: "cross_site_submission" }, 403);
      const walletAction = url.pathname.endsWith("/nonce") ? "nonce" : "verify";
      if (!(await rateLimit(env, `wallet_${walletAction}:${user.id}`, 10, 600))) {
        return jsonResponse({ error: "rate_limited", error_description: "Too many wallet-linking attempts. Try again later." }, 429);
      }

      if (walletAction === "nonce") {
        const nonce = await issueWalletNonce(env, user.id, url);
        if (!nonce) return jsonResponse({ error: "nonce_store_unavailable" }, 500);
        return jsonResponse({
          nonce: nonce.nonce,
          domain: nonce.domain,
          uri: nonce.uri,
          chainId: nonce.chainId,
          issuedAt: nonce.issuedAt,
          expiresAt: new Date(nonce.expiresAtMs).toISOString(),
        });
      }

      const parsedBody = await readJsonObjectBody(request, 12_288);
      if (!parsedBody.ok) {
        return jsonResponse(
          { error: parsedBody.status === 413 ? "request_too_large" : "invalid_json" },
          parsedBody.status,
        );
      }
      const payload = parsedBody.body;
      const message = payload.message;
      const signature = payload.signature;
      if (typeof message !== "string" || message.length === 0 || message.length > 8192) {
        return jsonResponse({ error: "invalid_message" }, 400);
      }
      if (typeof signature !== "string" || signature.length < 64 || signature.length > 128) {
        return jsonResponse({ error: "invalid_signature" }, 400);
      }
      const proof = await verifyWalletProof(env, user.id, message, signature, url);
      if (!proof.ok) return jsonResponse({ error: proof.error }, proof.status);
      const subjectPubkey = proof.subjectPubkey;
      try {
        await env.DB.prepare(
          `INSERT INTO web_wallets (user_id, pubkey, created_at, updated_at)
           VALUES (?, ?, datetime('now'), datetime('now'))
           ON CONFLICT(user_id) DO UPDATE SET
             created_at = CASE WHEN web_wallets.pubkey = excluded.pubkey THEN web_wallets.created_at ELSE excluded.created_at END,
             pubkey = excluded.pubkey,
             updated_at = excluded.updated_at`,
        )
          .bind(user.id, subjectPubkey)
          .run();
      } catch {
        const conflict = await env.DB.prepare(`SELECT user_id FROM web_wallets WHERE pubkey = ?`)
          .bind(subjectPubkey)
          .first<{ user_id: string }>()
          .catch(() => null);
        if (conflict && conflict.user_id !== user.id) {
          return jsonResponse({ error: "wallet_already_linked", error_description: "That wallet is already linked to another account." }, 409);
        }
        return jsonResponse({ error: "wallet_link_failed" }, 500);
      }
      await trackEvent(env, "wallet_linked", user.id, request);
      return jsonResponse({ ok: true, subjectPubkey });
    }

    if (url.pathname === "/edge/sessions/revoke") {
      if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
      if (!user) return jsonResponse({ error: "sign_in_required" }, 401);
      if (isCrossSiteSubmission(request, url)) return jsonResponse({ error: "cross_site_submission" }, 403);
      if (!(await rateLimit(env, `edge_revoke:${user.id}`, 20, 600))) {
        return jsonResponse({ error: "rate_limited", error_description: "Too many session revocation attempts. Try again later." }, 429);
      }
      const parsedBody = await readJsonObjectBody(request, 4096);
      if (!parsedBody.ok) {
        return jsonResponse(
          { error: parsedBody.status === 413 ? "request_too_large" : "invalid_json" },
          parsedBody.status,
        );
      }
      const sessionId = parsedBody.body.sessionId;
      if (typeof sessionId !== "string" || !/^ses_[a-f0-9]{32}$/.test(sessionId)) {
        return jsonResponse({ error: "invalid_session_id" }, 400);
      }
      const walletLookup = await getLinkedWallet(env, user.id);
      if (walletLookup.kind === "unavailable") {
        return jsonResponse({ error: "session_revoke_unavailable" }, 503);
      }
      if (walletLookup.kind === "none") return jsonResponse({ error: "wallet_link_required" }, 409);
      let changes = 0;
      try {
        const updated = await env.DB.prepare(
          `UPDATE auth_sessions
           SET revoked_at = ?
           WHERE id = ? AND subject_pubkey = ? AND revoked_at IS NULL`,
        )
          .bind(new Date().toISOString(), sessionId, walletLookup.wallet.pubkey)
          .run();
        changes = updated.meta.changes ?? 0;
      } catch {
        return jsonResponse({ error: "session_revoke_unavailable" }, 500);
      }
      if (changes !== 1) return jsonResponse({ error: "session_not_found_or_already_revoked" }, 404);
      await trackEvent(env, "edge_session_revoked", user.id, request);
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/" && request.method === "GET") {
      // Anonymous page views are deduped per path+IP per 15 min so hostile
      // traffic cannot burn the free-plan D1 write quota or fill the shared
      // database.
      if (user || !(await recentlyViewed(env, "/", clientIp(request)))) {
        await trackEvent(env, "page_view", user?.id ?? null, request);
      }
      return html(page("Autonomous liquidity for Solana DLMM", `${nav(!!user)}<main id="main">${LANDING}</main>`));
    }

    if (url.pathname === "/signup" || url.pathname === "/login") {
      const mode: AuthMode = url.pathname === "/login" ? "login" : "signup";
      const isLoginPath = mode === "login";
      const noStore = { "Cache-Control": "no-store" };
      if (request.method === "GET") {
        // Render a notice instead of redirecting: a hard redirect traps the
        // browser Back button in a bounce loop (/dashboard -> /login -> /dashboard).
        if (user)
          return html(
            page(
              "Already signed in",
              `${nav(true)}<main id="main"><h1 style="margin-top:40px">You're already signed in</h1><p class="muted">As ${escapeHtml(user.email)}.</p><p><a class="btn" href="/dashboard">Go to dashboard</a> <a class="btn secondary" href="/logout">Sign out</a></p></main>`,
            ),
            { headers: noStore },
          );
        // Dedupe signup/login views separately from the landing page so the
        // funnel stays honest without letting a request loop write freely.
        if (!(await recentlyViewed(env, url.pathname, clientIp(request)))) {
          await trackEvent(env, "page_view", null, request);
        }
        const notice =
          isLoginPath && url.searchParams.get("registered") === "1"
            ? "If that email was available, your account is ready. Sign in to continue."
            : undefined;
        return html(authForm(mode, undefined, undefined, notice), { headers: noStore });
      }
      if (request.method === "POST") {
        const ip = clientIp(request);
        // CSRF check before the rate limiter so forged cross-site posts can't burn a victim IP's budget.
        if (isCrossSiteSubmission(request, url)) {
          return html(authForm(mode, "Cross-site submissions are not allowed."), { status: 403, headers: noStore });
        }
        const allowed = await rateLimit(
          env,
          `${isLoginPath ? "login" : "signup"}:${ip}`,
          isLoginPath ? 20 : 5,
          isLoginPath ? 600 : 3600,
        );
        if (!allowed) {
          if (isLoginPath) await recordLoginThrottled(env);
          return html(authForm(mode, "Too many attempts — try again later."), { status: 429, headers: noStore });
        }
        // Enforce the 8 KB budget on bytes actually read, not a Content-Length
        // header that a chunked request can omit.
        const parsedForm = await readFormDataBody(request, 8192);
        if (!parsedForm.ok) {
          return html(
            authForm(mode, parsedForm.status === 413 ? "Request too large." : "Invalid form submission."),
            { status: parsedForm.status, headers: noStore },
          );
        }
        const form = parsedForm.form;
        const email = String(form.get("email") ?? "").trim().toLowerCase();
        const password = String(form.get("password") ?? "");
        if (!email || !email.includes("@") || email.length > 254)
          return html(authForm(mode, "Enter a valid email.", email), { status: 400, headers: noStore });
        // Length caps apply at signup only — login must accept any previously allowed password.
        if (!isLoginPath && password.length > 1024)
          return html(authForm("signup", "Password must be at most 1024 characters.", email), { status: 400, headers: noStore });
        if (!isLoginPath && password.length < 8)
          return html(authForm("signup", "Password must be at least 8 characters.", email), { status: 400, headers: noStore });

        if (!isLoginPath) {
          // Allowlisted admin emails never verify ownership, so they can only
          // register with the operator-held invite secret, and only they can
          // become invite-verified founders.
          const allowlisted = adminEmails(env).includes(email);
          if (allowlisted) {
            const invite = String(form.get("invite") ?? "");
            if (!env.ADMIN_INVITE_SECRET || !(await constantTimeEqual(invite, env.ADMIN_INVITE_SECRET))) {
              return html(authForm("signup", "That email requires an invite code.", email), { status: 403, headers: noStore });
            }
          }
          const salt = randomHex(16);
          const pwHash = await hashPassword(password, salt);
          const userId = randomHex(16);
          try {
            // Account creation is a single insert; the first session is
            // created by an explicit sign-in, so a failed session can never
            // leave a half-created account behind.
            await env.DB.prepare(
              `INSERT INTO web_users (id, email, password_hash, salt, created_at, is_founder)
               VALUES (?, ?, ?, ?, datetime('now'), ?)`,
            )
              .bind(userId, email, pwHash, salt, allowlisted ? 1 : 0)
              .run();
            await trackEvent(env, "signup", userId, request);
          } catch {
            // A duplicate (existing or concurrent) must be indistinguishable
            // from a fresh signup; only a real failure surfaces as an error.
            const existing = await findUserByEmail(env, email);
            if (existing === null) {
              return html(authForm("signup", "Could not create the account right now. Try again."), { status: 503, headers: noStore });
            }
          }
          return new Response(null, { status: 302, headers: { Location: "/login?registered=1", ...noStore } });
        }

        const row = await findUserByEmail(env, email);
        if (row === null) {
          // Spend the same PBKDF2 work as a real verification so response
          // timing never reveals whether the address is registered.
          await hashPassword(password, DUMMY_PASSWORD_SALT);
          await trackEvent(env, "login_failed", null, request);
          return html(authForm("login", "Invalid email or password.", email), { status: 401, headers: noStore });
        }
        return signInExistingAccount(env, row, password, email, ip, request);
      }
    }

    if (url.pathname === "/logout") {
      if (!isSameOriginNavigation(request, url)) {
        return Response.redirect(new URL("/", request.url).toString(), 302);
      }
      const cookie = request.headers.get("Cookie") ?? "";
      const match = cookie.match(/prism_session=([a-f0-9]{64})/);
      const token = match?.[1];
      if (token) {
        const tokenHash = await sha256Hex(token);
        await env.DB.prepare(`DELETE FROM web_sessions WHERE token_hash = ?`).bind(tokenHash).run();
      }
      return new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": cookieHeader("", 0) } });
    }

    if (url.pathname === "/dashboard") {
      if (!user) return Response.redirect(new URL("/login", request.url).toString(), 302);
      await trackEvent(env, "page_view", user.id, request);
      // no-store: after sign out the browser Back button must not resurrect
      // the cached dashboard.
      return html(await dashboard(env, user), { headers: { "Cache-Control": "no-store" } });
    }

    return html(page("Not found", `${nav(!!user)}<main id="main"><h1>404</h1><p>Page not found.</p></main>`), { status: 404 });
}

interface NewSession {
  readonly id: string;
  readonly token: string;
  readonly tokenHash: string;
}

async function newSession(): Promise<NewSession> {
  const token = randomHex(32);
  return { id: randomHex(16), token, tokenHash: await sha256Hex(token) };
}

function sessionResponse(token: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/dashboard",
      "Cache-Control": "no-store",
      "Set-Cookie": cookieHeader(token, 30 * 86400),
    },
  });
}

/**
 * Verifies credentials for an existing account and starts a session.
 *
 * The attempt budget is reserved atomically per account+client BEFORE the
 * password hash runs, so concurrent guesses can never race the limit, and an
 * attacker on another client cannot lock the owner out of their own account.
 */
async function signInExistingAccount(
  env: Env,
  row: UserRow,
  password: string,
  email: string,
  ip: string,
  request: Request,
): Promise<Response> {
  const allowed = await rateLimit(env, `login_attempt:${row.id}:${ip}`, 10, 600);
  if (!allowed) {
    await trackEvent(env, "login_rate_limited", row.id, request);
    return htmlResponse(authForm("login", "Too many attempts — try again in a few minutes.", email), 429);
  }
  const pwHash = await hashPassword(password, row.salt);
  if (!(await constantTimeEqual(pwHash, row.password_hash))) {
    await trackEvent(env, "login_failed", row.id, request);
    return htmlResponse(authForm("login", "Invalid email or password.", email), 401);
  }
  return finishLogin(env, row.id, request);
}

async function finishLogin(env: Env, userId: string, request: Request): Promise<Response> {
  const session = await newSession();
  try {
    await env.DB.prepare(
      `INSERT INTO web_sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, datetime('now'), datetime('now', '+30 days'))`,
    )
      .bind(session.id, userId, session.tokenHash)
      .run();
  } catch {
    return htmlResponse(authForm("login", "Sign in is temporarily unavailable. Try again."), 503);
  }
  await trackEvent(env, "login", userId, request);
  return sessionResponse(session.token);
}
