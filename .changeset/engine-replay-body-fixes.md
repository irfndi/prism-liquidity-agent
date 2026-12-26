---
"prism-liquidity-agent": patch
---

Fix replay network fidelity: binary response bodies are captured base64 and decoded to bytes, null-body statuses (204/205/304) replay with a null body, and capture cleanup removes the SQLite `-journal` sidecar.

Also scan decoded binary response bodies for credentials during capture, match binary media types case-insensitively, and extract the scratch-database sidecar cleanup helper.
