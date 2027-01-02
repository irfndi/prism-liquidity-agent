import type { Hono } from "hono";
import type { ApiHonoEnv } from "../env";
import { parseSessionScopes } from "../lib/session";

const DEVICE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

const DEVICE_CSS = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #07101f; color: #e8eef8; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { width: min(100%, 560px); padding: 32px; border: 1px solid rgba(125, 211, 252, 0.22); border-radius: 20px; background: rgba(10, 18, 34, 0.92); box-shadow: 0 24px 80px rgba(0, 0, 0, 0.35); }
h1 { margin: 0 0 10px; font-size: 1.65rem; }
p { line-height: 1.55; color: #b8c5d8; }
code, input { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
form { display: flex; gap: 10px; margin: 22px 0; }
input { min-width: 0; flex: 1; padding: 12px 14px; border: 1px solid #334155; border-radius: 10px; background: #07101f; color: #f8fbff; text-transform: uppercase; letter-spacing: 0.08em; }
button { border: 0; border-radius: 10px; padding: 12px 16px; color: #06111f; background: #7dd3fc; font-weight: 750; cursor: pointer; }
button.secondary { color: #e8eef8; background: #263449; }
button.danger { color: #fff; background: #b4465c; }
button:disabled { cursor: wait; opacity: 0.65; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 20px; }
.card { margin-top: 18px; padding: 16px; border: 1px solid #263449; border-radius: 14px; background: rgba(2, 8, 20, 0.55); }
.scopes { margin: 10px 0 0; padding-left: 20px; color: #d8e2f0; }
.scopes li { margin: 7px 0; }
.status { min-height: 1.5em; margin-top: 18px; color: #bae6fd; }
.status.error { color: #fda4af; }
.muted { color: #8293aa; font-size: 0.94rem; }
@media (max-width: 520px) { body { padding: 12px; } main { padding: 22px; } form, .actions { flex-direction: column; } button { width: 100%; } }
`;

const DEVICE_JS = `
(function () {
  var approveButton = document.getElementById("approve-device");
  var denyButton = document.getElementById("deny-device");
  var codeInput = document.getElementById("user_code");
  var status = document.getElementById("device-status");
  var actions = document.querySelector("[data-reviewed-code]");
  if (!codeInput || !status) return;

  // The decision is bound to the code the server rendered scopes for, never
  // to the editable input value at submit time. Editing the input requires a
  // new review before approval/denial is re-enabled.
  var reviewedCode = actions ? (actions.getAttribute("data-reviewed-code") || "").toUpperCase() : "";
  // Submission state is tracked separately from the reviewed-code check:
  // editing/restoring the input must never re-enable the buttons while a
  // decision is still in flight.
  var submitting = false;

  function setStatus(message, isError) {
    status.textContent = message;
    status.classList.toggle("error", !!isError);
  }

  function userCode() {
    return codeInput.value.trim().toUpperCase();
  }

  function reviewed() {
    return reviewedCode.length > 0 && userCode() === reviewedCode;
  }

  function updateActionState() {
    var enabled = !submitting && reviewed();
    if (approveButton) approveButton.disabled = !enabled;
    if (denyButton) denyButton.disabled = !enabled;
  }

  codeInput.addEventListener("input", function () {
    var matches = reviewed();
    setStatus(matches ? "" : "Review this code before approving or denying.", !matches);
    updateActionState();
  });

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

  async function signProof() {
    var provider = (window.phantom && window.phantom.solana) || window.solana;
    if (!provider || !provider.connect || !provider.signMessage) {
      throw new Error("No compatible Solana wallet found. Install Phantom or another wallet that supports signMessage.");
    }
    var nonce = await postJson("/v1/auth/nonce", {});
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
    return { message: message, signature: encodeBase58(new Uint8Array(signatureBytes)) };
  }

  async function submitDecision(decision) {
    if (submitting) return;
    if (!reviewed()) {
      setStatus("Review this code before approving or denying.", true);
      updateActionState();
      return;
    }
    submitting = true;
    updateActionState();
    setStatus("Open your Solana wallet to sign the " + decision + " proof…", false);
    try {
      var proof = await signProof();
      var result = await postJson("/v1/auth/device/approve", {
        userCode: reviewedCode,
        decision: decision,
        message: proof.message,
        signature: proof.signature
      });
      setStatus(decision === "approve"
        ? "Device approved for " + result.subjectPubkey + ". Return to the Prism CLI."
        : "Device login denied. Return to the Prism CLI.", false);
      if (approveButton) approveButton.remove();
      if (denyButton) denyButton.remove();
    } catch (error) {
      setStatus(error && error.message ? error.message : "Device authorization failed.", true);
    } finally {
      submitting = false;
      updateActionState();
    }
  }

  if (approveButton) approveButton.addEventListener("click", function () { submitDecision("approve"); });
  if (denyButton) denyButton.addEventListener("click", function () { submitDecision("deny"); });
})();
`;

interface DeviceCodePageRow {
  readonly status?: unknown;
  readonly scopes_json?: unknown;
  readonly expires_at?: unknown;
}

type DeviceLookup =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "unknown" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "found";
      readonly status: string;
      readonly scopes: ReadonlyArray<string>;
      readonly expiresAt: string | null;
      readonly expired: boolean;
    };

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "'":
        return "&#39;";
      default:
        return "&quot;";
    }
  });
}

function normalizeUserCode(value: string): string {
  return value.trim().toUpperCase();
}

function validUserCode(value: string): boolean {
  return /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(value);
}

async function lookupDeviceCode(db: D1Database, userCode: string): Promise<DeviceLookup> {
  if (userCode.length === 0) return { kind: "none" };
  if (!validUserCode(userCode)) return { kind: "invalid" };
  let row: DeviceCodePageRow | null;
  try {
    row = await db
      .prepare("SELECT status, scopes_json, expires_at FROM auth_device_codes WHERE user_code = ?")
      .bind(userCode)
      .first<DeviceCodePageRow>();
  } catch {
    return { kind: "unavailable" };
  }
  if (row === null || typeof row.status !== "string") return { kind: "unknown" };
  const scopes = parseSessionScopes(row.scopes_json);
  if (scopes === null) return { kind: "unavailable" };
  const expiresAt = typeof row.expires_at === "string" ? row.expires_at : null;
  const expiresMs = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
  return {
    kind: "found",
    status: row.status,
    scopes,
    expiresAt,
    expired: !Number.isFinite(expiresMs) || expiresMs <= Date.now(),
  };
}

function scopeLabel(scope: string): string {
  switch (scope) {
    case "telemetry:write":
      return "share privacy-preserving usage telemetry";
    case "alerts:write":
      return "create alert events";
    case "relay:agent":
      return "connect this CLI as an encrypted relay agent";
    case "relay:client":
      return "connect as an encrypted relay client";
    case "signals:publish":
      return "publish signed trading signals";
    case "signals:subscribe":
      return "subscribe to trading signals";
    default:
      return "use an unknown Prism capability";
  }
}

function renderDevicePage(userCode: string, lookup: DeviceLookup): string {
  const escapedCode = escapeHtml(userCode);
  let detail = "";
  let actions = "";
  if (lookup.kind === "none") {
    detail = `<div class="card"><p>Enter the code shown by <code>prism login --device</code>, then review the requested access before signing.</p></div>`;
  } else if (lookup.kind === "invalid") {
    detail = `<div class="card"><p class="status error">Codes use the format <code>ABCD-EFGH</code>.</p></div>`;
  } else if (lookup.kind === "unknown") {
    detail = `<div class="card"><p class="status error">Unknown device code. Check the CLI output and try again before it expires.</p></div>`;
  } else if (lookup.kind === "unavailable") {
    detail = `<div class="card"><p class="status error">Device authorization is temporarily unavailable. Try again shortly.</p></div>`;
  } else {
    const scopeItems = lookup.scopes
      .map((scope) => `<li><code>${escapeHtml(scope)}</code> — ${escapeHtml(scopeLabel(scope))}</li>`)
      .join("");
    const expiry = lookup.expiresAt === null ? "unknown" : escapeHtml(lookup.expiresAt.replace("T", " ").slice(0, 19) + " UTC");
    if (lookup.expired) {
      detail = `<div class="card"><p class="status error">This device code expired. Run <code>prism login --device</code> again.</p></div>`;
    } else if (lookup.status !== "pending") {
      detail = `<div class="card"><p>This device code is already <strong>${escapeHtml(lookup.status)}</strong>.</p><p class="muted">Expiry: ${expiry}</p></div>`;
    } else {
      detail = `<div class="card"><h2>Requested access</h2><ul class="scopes">${scopeItems}</ul><p class="muted">Expiry: ${expiry}</p><p>Approval signs a non-custodial Sign-In With Solana proof. Prism never receives your private keys, and the CLI session token is shown only to the CLI.</p></div>`;
      actions = `<div class="actions" data-reviewed-code="${escapedCode}"><button id="approve-device" type="button">Approve with wallet</button><button id="deny-device" class="danger" type="button">Deny</button></div>`;
    }
  }

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Authorize Prism CLI</title><style>${DEVICE_CSS}</style></head><body><main>
<h1>Authorize Prism CLI</h1>
<p>Connect a local Prism CLI to your Solana identity without custody or a browser-visible API token.</p>
<form action="/device" method="get">
  <label class="muted" for="user_code" style="position:absolute;left:-10000px">Device code</label>
  <input id="user_code" name="user_code" inputmode="latin" autocomplete="off" spellcheck="false" maxlength="9" pattern="[A-HJ-NP-Za-hj-np-z2-9]{4}-[A-HJ-NP-Za-hj-np-z2-9]{4}" placeholder="ABCD-EFGH" value="${escapedCode}">
  <button class="secondary" type="submit">Review code</button>
</form>
${detail}
${actions}
<p id="device-status" class="status" aria-live="polite"></p>
<p class="muted">Only approve a code you requested in your own terminal.</p>
</main><script src="/device.js" defer></script></body></html>`;
}

export function registerDevicePageRoutes(app: Hono<ApiHonoEnv>): void {
  app.get("/device.js", () => {
    return new Response(DEVICE_JS, {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        ...DEVICE_HEADERS,
      },
    });
  });

  app.get("/device", async (c) => {
    const userCode = normalizeUserCode(c.req.query("user_code") ?? "");
    const lookup = await lookupDeviceCode(c.env.DB, userCode);
    return new Response(renderDevicePage(userCode, lookup), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ...DEVICE_HEADERS,
      },
    });
  });
}
