# blood-browser trial: blood-native headless browser as an e2e harness

Status: **evaluated, not adopted.** `@context-dot-dev/blood-browser` is never a
dependency of this repo. The trial lives in an opt-in bench suite that skips
cleanly unless a binary is installed, and it runs read-only against a loopback
`HttpStatusServer` fixture with a mocked snapshot (no live/canary servers, no
network).

## What it is

A single-file headless browser written from scratch in Blood (no Chromium).
The npm package is a small launcher plus a per-platform native binary
(28.5 MB for `linux-x64`, 0.1.14). It ships a CLI (`text`, `markdown`, `html`,
`screenshot`, `pdf`, `eval`, `extract`, `tables`, `render`), an MCP server
(`mcp`, `serve --mcp`), a CDP server (`serve --cdp`), and a WebDriver server.
It needs glibc 2.28+ and AVX2 on x86-64 (Armv8.2 dotprod on arm64); macOS is
Apple-silicon only; MIT.

## Running the trial

```sh
npm install --prefix /tmp/bb @context-dot-dev/blood-browser@0.1.14
BLOOD_BROWSER_BIN=/tmp/bb/node_modules/.bin/blood-browser \
  bun --bun vitest run bench/blood-browser-trial.test.ts
```

Without `BLOOD_BROWSER_BIN` (or a `blood-browser` on PATH) the suite reports
6 skipped tests. With a binary it starts the status server, then asserts:

- plain `fetch` on `/status` as the baseline,
- `text` and `text --json` extraction of the same payload (content unchanged),
- `screenshot` of `/health` producing a real PNG,
- JS execution on an inline HTML fixture (`text` runs the script, `--no-javascript`
  does not, `eval --script` returns the computed value),
- `-H "Authorization: ..."` header propagation (auth-style surfaces).

## Measured (Asus box, Linux x86_64, 2026-12-31, loopback only)

| Path | Median latency | Peak RSS (`VmHWM`) |
| --- | --- | --- |
| plain `fetch` of `/status` (50 rounds, same process) | 1.2–2.7 ms | — (no extra process) |
| `blood-browser text /status` via npm launcher (0.1.14) | 37–94 ms | ~23 MB |
| `blood-browser text /status` native binary (0.1.6) | 13–15 ms | ~12 MB |
| `blood-browser screenshot /health` via npm launcher (0.1.14) | ~370–520 ms | ~23 MB |
| `blood-browser serve --cdp` idle (0.1.14) | — | 8.9 MB |

The gap between the npm launcher and the direct binary is Node starting the
launcher script (execve replaces it on Node 22.15+, but startup is still paid);
pin and call the native binary if this is ever adopted.

## Capabilities checked

| Surface | Result |
| --- | --- |
| JSON endpoint read as `text`/`--json` | works; envelope has `status`, `content`, `timings` |
| `--json` `content_type` | reports the extraction type (`text/plain`), not the server's `application/json` |
| Screenshot of a JSON endpoint | works (PNG 1280x720), but it is just the JSON in a `<pre>` — no UI value |
| JS execution | executes inline, module scripts, `setTimeout`, promises, `fetch`, `XMLHttpRequest`, `localStorage`, `getComputedStyle` |
| `--no-javascript` | works |
| `-H` / cookies / `--cookie-file` | headers reach the server; loopback status reads need no auth anyway |
| MCP stdio (`mcp`) | initializes; tools include `goto`, `search`, `markdown`, `html`, `elements`, ... |
| CDP (`serve --cdp`) | `/json/version` reports `Chrome/151.0.0.0` + `blood-browser/0.1`; Playwright `connectOverCDP` path is plausible but untested (no driver installed) |
| Chromium | not required; nothing to download beyond the 28.5 MB binary |

## Fit for prism

Prism's shipped surfaces are JSON (`/health`, `/status`, `/v1/*`), Markdown
(`docs/`), and CLI text/JSON (`prism report`, `prism status`). None of them is
an HTML page, so a browser engine adds nothing that `fetch` plus the existing
vitest suites do not already cover — at 15–90x the latency and a 23 MB process
per call.

Where it would earn a place:

- an HTML companion/dashboard or a rendered HTML report we actually ship and
  want screenshot/click e2e coverage for,
- visual artifacts (screenshots/PDF) of those pages in CI without Chromium,
- agent-side debugging over MCP or a Playwright-compatible driver over CDP.

Until one of those surfaces exists, plain fetch stays the harness. The bench
prototype is the cheap tripwire: install the binary, run it, and the same
harness grows real assertions if a page ships.

## Upstream

No bugs were hit in 0.1.14 during the trial, so no issues were filed against
context-dot-dev/blood-browser. The only quirk observed is the `--json`
`content_type` normalisation noted above.
