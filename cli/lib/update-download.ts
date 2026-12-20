/** Release download, checksum, and GPG signature verification helpers. */
import { createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { pipeline } from "stream/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { RELEASE_GPG_PUBKEY } from "../../engine/release-pubkey.js";
import { requireSecureEndpointUrl } from "../../engine/endpoint-url.js";
import { UpdateAbort } from "./update-common.js";

const MAX_REDIRECT_HOPS = 5;

function assertSecureDownloadUrl(url: string, label: string): string {
  try {
    return requireSecureEndpointUrl(url, label);
  } catch (err) {
    throw new UpdateAbort(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Fetch a release asset while re-validating every redirect hop. The default
 * `redirect: "follow"` would let an https endpoint bounce the request to plain
 * http or an internal host without passing the transport-security check.
 */
async function fetchSecureDownload(
  url: string,
  label: string,
  timeoutMs: number,
): Promise<Response> {
  let current = assertSecureDownloadUrl(url, label);
  // One deadline covers the whole redirect chain; re-creating it per hop
  // would let a slow multi-redirect download outlive the intended timeout.
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; ; hop++) {
    const response = await fetch(current, {
      signal,
      redirect: "manual",
    });
    if (response.status < 300 || response.status >= 400) {
      return response;
    }
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => {});
    if (!location) {
      throw new UpdateAbort(`${label} redirect (${response.status}) is missing a Location header`);
    }
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new UpdateAbort(`${label} exceeded ${MAX_REDIRECT_HOPS} redirects`);
    }
    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch {
      throw new UpdateAbort(`${label} redirect points to an invalid URL`);
    }
    current = assertSecureDownloadUrl(next, `${label} redirect`);
  }
}

async function downloadFile(url: string, dest: string): Promise<void> {
  const response = await fetchSecureDownload(url, "Release download URL", 120_000);
  if (!response.ok) {
    throw new UpdateAbort(`Download failed: ${response.status} ${response.statusText}`);
  }
  if (!response.body) {
    throw new UpdateAbort("Download response has no body");
  }
  await pipeline(response.body, createWriteStream(dest));
}

function verifyChecksum(bundlePath: string, expectedHash: string): void {
  const fileBuffer = readFileSync(bundlePath);
  const actualHash = createHash("sha256").update(fileBuffer).digest("hex");
  if (actualHash !== expectedHash) {
    throw new UpdateAbort(`SHA-256 mismatch: expected ${expectedHash}, got ${actualHash}`);
  }
}

async function fetchAndValidateChecksum(url: string): Promise<string> {
  const response = await fetchSecureDownload(url, "Checksum URL", 15_000);
  if (!response.ok) {
    throw new UpdateAbort(
      `Failed to fetch SHA-256 checksum: ${response.status} ${response.statusText}`,
    );
  }
  const checksumText = (await response.text()).trim();
  if (!checksumText) {
    throw new UpdateAbort("SHA-256 checksum file is empty");
  }
  const [expectedHash] = checksumText.split(/\s+/);
  if (!expectedHash || !/^[a-fA-F0-9]{64}$/.test(expectedHash)) {
    throw new UpdateAbort("SHA-256 checksum file is malformed");
  }
  return expectedHash;
}

interface DownloadVerifyOptions {
  readonly signatureUrl?: string | undefined;
  /** Embedded release key override (tests); defaults to RELEASE_GPG_PUBKEY. */
  readonly pubkey?: string;
}

/**
 * Verify a detached GPG signature over the bundle with the embedded
 * release key, in a throwaway homedir. Fail-closed: any spawn failure,
 * import failure, non-zero exit, or missing VALIDSIG status refuses.
 */
async function verifyGpgSignature(
  bundlePath: string,
  signatureUrl: string,
  pubkey: string,
): Promise<void> {
  const sigPath = `${bundlePath}.asc`;
  await downloadFile(signatureUrl, sigPath);
  try {
    await verifyGpgSignatureFiles(bundlePath, sigPath, pubkey);
  } finally {
    rmSync(sigPath, { force: true });
  }
}

/** File-level core of verifyGpgSignature (exported for tests). */
export async function verifyGpgSignatureFiles(
  bundlePath: string,
  sigPath: string,
  pubkey: string,
): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "prism-gpg-"));
  try {
    const pubkeyPath = join(home, "pubkey.asc");
    writeFileSync(pubkeyPath, pubkey, { mode: 0o600 });
    const imported = spawnSync(
      "gpg",
      ["--batch", "--quiet", "--homedir", home, "--import", pubkeyPath],
      { encoding: "utf8" },
    );
    if (imported.error) {
      throw new UpdateAbort(
        `gpg not available (${imported.error.message}) — install gnupg to verify release signatures`,
      );
    }
    if (imported.status !== 0) {
      throw new UpdateAbort(
        `Failed to import embedded release key: ${(imported.stderr ?? "").slice(0, 200)}`,
      );
    }
    const verified = spawnSync(
      "gpg",
      [
        "--batch",
        "--quiet",
        "--homedir",
        home,
        "--status-fd",
        "1",
        "--verify",
        sigPath,
        bundlePath,
      ],
      { encoding: "utf8" },
    );
    if (verified.error) {
      throw new UpdateAbort(
        `gpg not available (${verified.error.message}) — install gnupg to verify release signatures`,
      );
    }
    const valid = verified.status === 0 && (verified.stdout ?? "").includes("[GNUPG:] VALIDSIG");
    if (!valid) {
      throw new UpdateAbort("GPG release signature verification FAILED — refusing to install");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(sigPath, { force: true });
  }
}

export async function downloadAndVerify(
  url: string,
  sha256Url: string | undefined,
  bundlePath: string,
  opts?: DownloadVerifyOptions,
): Promise<void> {
  console.log("Downloading...");
  await downloadFile(url, bundlePath);
  console.log(`✓ Downloaded to ${bundlePath}`);

  if (!sha256Url) {
    throw new UpdateAbort(
      "Release manifest missing SHA-256 URL — refusing to install without integrity check",
    );
  }

  console.log("Verifying SHA-256 checksum...");
  const expectedHash = await fetchAndValidateChecksum(sha256Url);
  verifyChecksum(bundlePath, expectedHash);

  const pubkey = opts?.pubkey ?? RELEASE_GPG_PUBKEY;
  const signatureUrl = opts?.signatureUrl ?? "";
  if (pubkey.trim() === "") {
    // Honest interim state: same-origin SHA-256 is integrity-only. Once a
    // maintainer embeds a key (engine/release-pubkey.ts), this branch and
    // the fail-closed branch below flip automatically.
    console.log(
      signatureUrl
        ? "✓ SHA-256 checksum verified (release signature present but NOT checked — no release key embedded in this build)"
        : "✓ SHA-256 checksum verified (integrity only — release signature not checked)",
    );
    return;
  }
  if (!signatureUrl) {
    throw new UpdateAbort(
      "Release signature missing but a release signing key is embedded — refusing unsigned install",
    );
  }
  await verifyGpgSignature(bundlePath, signatureUrl, pubkey);
  console.log("✓ SHA-256 checksum and GPG signature verified");
}
