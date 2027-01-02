/**
 * prism-web — public website worker: landing page, email/password sign in,
 * usage analytics dashboard. Self-contained (no external deps); D1-backed.
 */

interface Env {
  DB: D1Database;
  ENVIRONMENT?: string;
  ADMIN_EMAILS?: string;
}

const encoder = new TextEncoder();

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

/**
 * Fixed-window rate limiter backed by the web_throttle D1 table.
 * Returns true when the action is allowed (and consumes one unit of budget).
 * Fail-open on DB errors so analytics/throttle outages never break auth.
 */
async function maybeCleanupThrottle(env: Env): Promise<void> {
  // Opportunistic cleanup (~2%) so expired rows from rotated IPs don't accumulate.
  if (Math.random() < 0.02) {
    await env.DB.prepare(`DELETE FROM web_throttle WHERE window_start < datetime('now', '-2 hours')`).run();
  }
}

async function rateLimit(env: Env, key: string, limit: number, windowSeconds: number): Promise<boolean> {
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
    await maybeCleanupThrottle(env);
    return (row?.count ?? 1) <= limit;
  } catch {
    return true;
  }
}

/** True when this IP already logged an anonymous page_view in the last 15 minutes. */
async function recentlyViewed(env: Env, ip: string): Promise<boolean> {
  try {
    const key = `view:${ip}`;
    const row = await env.DB.prepare(`SELECT window_start FROM web_throttle WHERE key = ?`)
      .bind(key)
      .first<{ window_start: string }>();
    const now = Math.floor(Date.now() / 1000);
    if (row && now - Math.floor(new Date(row.window_start + "Z").getTime() / 1000) < 900) return true;
    await env.DB.prepare(
      `INSERT INTO web_throttle (key, count, window_start) VALUES (?, 0, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET window_start = datetime('now')`,
    )
      .bind(key)
      .run();
    await maybeCleanupThrottle(env);
    return false;
  } catch {
    return false;
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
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
input { width: 100%; padding: 10px; border-radius: 8px; border: 1px solid #334155; background: #0a0e1a; color: #e6ebf4; font-size: 15px; }
.error { color: #f87171; font-size: 14px; margin-top: 10px; }
table { width: 100%; border-collapse: collapse; margin: 20px 0 60px; font-size: 14px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #1f2937; }
th { color: #94a3b8; font-weight: 600; }
.bar { background: #38bdf8; height: 14px; border-radius: 3px; min-width: 2px; }
h2.section { margin: 34px 0 12px; font-size: 19px; }
.muted { color: #64748b; font-size: 13px; }
`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Prism</title><style>${CSS}</style></head><body><div class="wrap">${body}</div></body></html>`;
}

function nav(authed: boolean): string {
  const right = authed
    ? `<a class="btn secondary" href="/dashboard">Dashboard</a> <a class="btn secondary" href="/logout">Sign out</a>`
    : `<a class="btn secondary" href="/login">Sign in</a> <a class="btn" href="/signup">Get started</a>`;
  return `<nav><a class="brand" href="/">Prism<span>.</span></a><div>${right}</div></nav>`;
}

const LANDING = `
<div class="hero">
  <h1>Autonomous liquidity<br>for Solana DLMM.</h1>
  <p>Prism is an autonomous market-making engine for Meteora DLMM pools. Pick a proven strategy, copy top operators — without giving up custody of your wallet.</p>
  <a class="btn" href="/signup">Create free account</a>
  <p class="muted" style="margin-top:14px">Start in paper-trading mode — no capital at risk.</p>
</div>
<div class="grid">
  <div class="card"><h3>Proven strategies</h3><p>Battle-tested liquidity strategies for DLMM bins — tight ranges, wide ranges, single-sided deposits — verified against historical pool data before they ship.</p></div>
  <div class="card"><h3>Strategy marketplace</h3><p>Browse strategies from other operators, or publish your own and earn a share of the profits they make.</p></div>
  <div class="card"><h3>Copy trading</h3><p>Mirror top operators automatically. Non-custodial: your keys never leave your machine.</p></div>
  <div class="card"><h3>Public leaderboard</h3><p>Strategies and operators ranked on realized performance — see who actually delivers before you copy them.</p></div>
  <div class="card"><h3>Safety first</h3><p>Every transaction waits for your manual approval, and autonomous circuit breakers halt the agent on drawdowns or compromised tokens.</p></div>
  <div class="card"><h3>Usage analytics</h3><p>Track your agent's scans, positions and performance from one dashboard. The engine runs locally and works offline.</p></div>
</div>
<h2 class="section" style="text-align:center">How it works</h2>
<div class="grid" style="padding-top:12px">
  <div class="card"><h3>1. Create a free account</h3><p>Sign up with an email — no wallet connection or deposit required.</p></div>
  <div class="card"><h3>2. Run the engine locally</h3><p>Install the CLI on your own box and start in paper-trading mode to test strategies risk-free.</p></div>
  <div class="card"><h3>3. Copy or publish</h3><p>Mirror a leaderboard strategy, or list your own on the marketplace when you're ready to go live.</p></div>
</div>
<p class="muted" style="text-align:center;padding-bottom:40px">Early access — free while in beta. Fees and profit sharing arrive with the strategy marketplace.</p>
`;

function authForm(mode: "login" | "signup", error?: string): string {
  const isLogin = mode === "login";
  return page(isLogin ? "Sign in" : "Create account", `
${nav(false)}
<form method="post" action="/${mode}">
  <h1>${isLogin ? "Sign in to Prism" : "Create your account"}</h1>
  <label for="email">Email</label>
  <input id="email" name="email" type="email" required autocomplete="email">
  <label for="password">Password${isLogin ? "" : " (min 8 chars)"}</label>
  <input id="password" name="password" type="password" required autocomplete="${isLogin ? "current-password" : "new-password"}">
  ${error ? `<p class="error">${error}</p>` : ""}
  <div style="margin-top:18px"><button class="btn" type="submit">${isLogin ? "Sign in" : "Sign up"}</button></div>
  <p class="muted" style="margin-top:14px">${isLogin ? `No account? <a href="/signup">Sign up</a>` : `Have an account? <a href="/login">Sign in</a>`}</p>
</form>`);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

interface SessionUser {
  id: string;
  email: string;
}

async function getSessionUser(env: Env, request: Request): Promise<SessionUser | null> {
  const cookie = request.headers.get("Cookie") ?? "";
  const match = cookie.match(/prism_session=([a-f0-9]{64})/);
  if (!match) return null;
  const tokenHash = await sha256Hex(match[1]);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email FROM web_sessions s JOIN web_users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > datetime('now')`,
  )
    .bind(tokenHash)
    .first<{ id: string; email: string }>();
  return row ?? null;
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
}

function bars(rows: { day: string; n: number }[]): string {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return rows
    .map(
      (r) =>
        `<tr><td>${r.day}</td><td>${r.n}</td><td style="width:60%"><div class="bar" style="width:${Math.max(2, Math.round((r.n / max) * 100))}%"></div></td></tr>`,
    )
    .join("");
}

function pct(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—";
}

function isAdmin(env: Env, email: string): boolean {
  const list = (env.ADMIN_EMAILS ?? "join.mantap@gmail.com")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.toLowerCase());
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
<h1 style="margin-top:30px">Your usage</h1>
<p class="muted">Signed in as ${escapeHtml(user.email)} · member since ${escapeHtml(memberSince?.created_at?.slice(0, 10) ?? "—")} · all dates UTC</p>
<div class="grid" style="padding-bottom:10px">
  <div class="card"><div class="stat">${myEvents?.n ?? 0}</div><p>Your events (all time)</p></div>
  <div class="card"><div class="stat">${myLogins?.n ?? 0}</div><p>Your logins (14d)</p></div>
  <div class="card"><div class="stat">${myViews?.n ?? 0}</div><p>Your page views (14d)</p></div>
</div>
<h2 class="section">Your activity per day</h2>
<table><tr><th>Day</th><th>Events</th><th></th></tr>${bars(myActivity.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</table>
<p class="muted" style="padding-bottom:40px">Agent scan and position analytics arrive here once the CLI links to your account.</p>
`;
  return page("Dashboard", body);
}

async function dashboard(env: Env, user: SessionUser): Promise<string> {
  if (!isAdmin(env, user.email)) return myDashboard(env, user);
  const window = `date(created_at) >= date('now', '-13 days')`;
  const [web_users, signups, logins, views, active, activeToday, active7d, funnel, topPages, myEvents] = await Promise.all([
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
      `SELECT date(created_at) AS day, COUNT(DISTINCT user_id) AS n FROM web_events WHERE user_id IS NOT NULL AND ${window} GROUP BY day ORDER BY day DESC LIMIT 14`,
    ).all<{ day: string; n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT user_id) AS n FROM web_events WHERE user_id IS NOT NULL AND date(created_at) = date('now')`,
    ).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT user_id) AS n FROM web_events WHERE user_id IS NOT NULL AND date(created_at) >= date('now', '-6 days')`,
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
  ]);
  const signups14 = signups.results.reduce((a, r) => a + r.n, 0);
  const logins14 = logins.results.reduce((a, r) => a + r.n, 0);
  const landing = funnel?.landing ?? 0;
  const signupViews = funnel?.signup_views ?? 0;
  const loginFailed = funnel?.login_failed ?? 0;
  const loginTotal = logins14 + loginFailed;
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
<h1 style="margin-top:30px">Usage analytics</h1>
<p class="muted">Signed in as ${escapeHtml(user.email)} · all dates UTC</p>
<div class="grid" style="padding-bottom:10px">
  <div class="card"><div class="stat">${web_users?.n ?? 0}</div><p>Total accounts</p></div>
  <div class="card"><div class="stat">${activeToday?.n ?? 0}</div><p>Active users today</p></div>
  <div class="card"><div class="stat">${active7d?.n ?? 0}</div><p>Active users (7d)</p></div>
  <div class="card"><div class="stat">${signups14}</div><p>Signups (14d)</p></div>
  <div class="card"><div class="stat">${logins14}</div><p>Logins (14d)</p></div>
  <div class="card"><div class="stat">${pct(logins14, loginTotal)}</div><p>Login success rate (14d)</p></div>
</div>
<h2 class="section">Signup funnel (14d)</h2>
<table><tr><th>Step</th><th>Count</th><th>Conversion</th></tr>${funnelRows}</table>
<h2 class="section">Active users per day</h2>
<table><tr><th>Day</th><th>Count</th><th></th></tr>${bars(active.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</table>
<h2 class="section">Signups per day</h2>
<table><tr><th>Day</th><th>Count</th><th></th></tr>${bars(signups.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</table>
<h2 class="section">Logins per day</h2>
<table><tr><th>Day</th><th>Count</th><th></th></tr>${bars(logins.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</table>
<h2 class="section">Page views per day</h2>
<table><tr><th>Day</th><th>Count</th><th></th></tr>${bars(views.results) || `<tr><td colspan="3" class="muted">No data yet</td></tr>`}</table>
<h2 class="section">Top pages (14d)</h2>
<table><tr><th>Path</th><th>Views</th></tr>${topRows}</table>
<p class="muted" style="padding-bottom:40px">Your activity: ${myEvents?.n ?? 0} events recorded for your account.</p>
`;
  return page("Dashboard", body);
}

function cookieHeader(token: string, maxAge: number): string {
  return `prism_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch (err) {
      return new Response("Internal error", { status: 500 });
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

    const user = await getSessionUser(env, request);

    if (url.pathname === "/" && request.method === "GET") {
      // Anonymous page views are deduped per IP per 15 min so hostile traffic
      // cannot burn the free-plan D1 write quota or fill the shared database.
      if (user || !(await recentlyViewed(env, clientIp(request)))) {
        await trackEvent(env, "page_view", user?.id ?? null, request);
      }
      return html(page("Autonomous liquidity for Solana DLMM", `${nav(!!user)}${LANDING}`));
    }

    if (url.pathname === "/signup" || url.pathname === "/login") {
      if (request.method === "GET") {
        if (user) return Response.redirect(new URL("/dashboard", request.url), 302);
        await trackEvent(env, "page_view", null, request);
        return html(authForm(url.pathname === "/login" ? "login" : "signup"));
      }
      if (request.method === "POST") {
        const ip = clientIp(request);
        const length = Number(request.headers.get("Content-Length") ?? "0");
        if (length > 8192) return html(authForm(url.pathname === "/login" ? "login" : "signup", "Request too large."), { status: 413 });
        const isLoginPath = url.pathname === "/login";
        // CSRF check before the rate limiter so forged cross-site posts can't burn a victim IP's budget.
        const fetchSite = request.headers.get("Sec-Fetch-Site");
        const origin = request.headers.get("Origin");
        const crossSite =
          (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "same-site" && fetchSite !== "none") ||
          (origin !== null && new URL(origin).host !== url.host);
        if (crossSite) {
          return html(authForm(url.pathname === "/login" ? "login" : "signup", "Cross-site submissions are not allowed."), { status: 403 });
        }
        const allowed = await rateLimit(env, `${isLoginPath ? "login" : "signup"}:${ip}`, isLoginPath ? 20 : 5, isLoginPath ? 600 : 3600);
        if (!allowed) {
          return html(authForm(isLoginPath ? "login" : "signup", "Too many attempts — try again later."), { status: 429 });
        }
        const form = await request.formData();
        const email = String(form.get("email") ?? "").trim().toLowerCase();
        const password = String(form.get("password") ?? "");
        const isLogin = url.pathname === "/login";
        if (!email || !email.includes("@") || email.length > 254)
          return html(authForm(isLogin ? "login" : "signup", "Enter a valid email."), { status: 400 });
        // Length caps apply at signup only — login must accept any previously allowed password.
        if (!isLogin && password.length > 1024)
          return html(authForm("signup", "Password must be at most 1024 characters."), { status: 400 });
        if (!isLogin && password.length < 8) return html(authForm("signup", "Password must be at least 8 characters."), { status: 400 });

        if (!isLogin) {
          const existing = await env.DB.prepare(`SELECT id FROM web_users WHERE email = ?`).bind(email).first();
          if (existing) return html(authForm("signup", "That email is already registered — try signing in."), { status: 409 });
          const salt = randomHex(16);
          const pwHash = await hashPassword(password, salt);
          const userId = randomHex(16);
          await env.DB.prepare(
            `INSERT INTO web_users (id, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, datetime('now'))`,
          )
            .bind(userId, email, pwHash, salt)
            .run();
          await trackEvent(env, "signup", userId, request);
          return finishLogin(env, userId, request);
        }

        const row = await env.DB.prepare(`SELECT id, password_hash, salt FROM web_users WHERE email = ?`)
          .bind(email)
          .first<{ id: string; password_hash: string; salt: string }>();
        if (!row) {
          await trackEvent(env, "login_failed", null, request);
          return html(authForm("login", "Invalid email or password."), { status: 401 });
        }
        const failures = await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM web_events WHERE kind = 'login_failed' AND user_id = ? AND created_at > datetime('now', '-10 minutes')`,
        )
          .bind(row.id)
          .first<{ n: number }>();
        if ((failures?.n ?? 0) >= 10) {
          // distinct kind so the throttle window (which counts login_failed) is not extended by rejected retries
          await trackEvent(env, "login_rate_limited", row.id, request);
          return html(authForm("login", "Too many attempts — try again in a few minutes."), { status: 429 });
        }
        const pwHash = await hashPassword(password, row.salt);
        if (pwHash !== row.password_hash) {
          await trackEvent(env, "login_failed", row.id, request);
          return html(authForm("login", "Invalid email or password."), { status: 401 });
        }
        await trackEvent(env, "login", row.id, request);
        return finishLogin(env, row.id, request);
      }
    }

    if (url.pathname === "/logout") {
      const fetchSite = request.headers.get("Sec-Fetch-Site");
      if (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "same-site" && fetchSite !== "none") {
        return Response.redirect(new URL("/", request.url), 302);
      }
      const cookie = request.headers.get("Cookie") ?? "";
      const match = cookie.match(/prism_session=([a-f0-9]{64})/);
      if (match) {
        const tokenHash = await sha256Hex(match[1]);
        await env.DB.prepare(`DELETE FROM web_sessions WHERE token_hash = ?`).bind(tokenHash).run();
      }
      return new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": cookieHeader("", 0) } });
    }

    if (url.pathname === "/dashboard") {
      if (!user) return Response.redirect(new URL("/login", request.url), 302);
      await trackEvent(env, "page_view", user.id, request);
      return html(await dashboard(env, user));
    }

    return html(page("Not found", `${nav(!!user)}<h1>404</h1><p>Page not found.</p>`), { status: 404 });
}

async function finishLogin(env: Env, userId: string, request: Request): Promise<Response> {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  await env.DB.prepare(
    `INSERT INTO web_sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, datetime('now'), datetime('now', '+30 days'))`,
  )
    .bind(randomHex(16), userId, tokenHash)
    .run();
  return new Response(null, {
    status: 302,
    headers: { Location: new URL("/dashboard", request.url).pathname, "Set-Cookie": cookieHeader(token, 30 * 86400) },
  });
}
