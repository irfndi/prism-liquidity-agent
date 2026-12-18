/**
 * Endpoint URL hardening for credential-bearing and executable downloads.
 *
 * Production endpoints must use `https:`. Plain `http:` is allowed only for
 * loopback hosts (127.0.0.1 / localhost / ::1) so local dev servers and tests
 * can exercise the same code paths without weakening remote transport security.
 */

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/** True for https URLs and for http URLs pointing at a loopback host. */
export function isSecureEndpointUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

/** Return the URL unchanged when secure; throw a labelled error otherwise. */
export function requireSecureEndpointUrl(raw: string, label: string): string {
  if (!isSecureEndpointUrl(raw)) {
    throw new Error(
      `${label} must use https: (http is allowed only for localhost/127.0.0.1): ${raw}`,
    );
  }
  return raw;
}
