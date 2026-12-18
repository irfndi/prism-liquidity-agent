---
"prism-liquidity-agent": patch
---

BR 23/25a/27/20: sliced position-mark reads (1,192 B shares slice + 8 B range slice, cached ±20 bin-window reuse, minimal covering bin slices, fail-closed full SDK fallback), 72-byte SPL token-account `dataSlice` reads, 82-byte batched mint-authority slices, one wallet-wide position-head fetch per cycle, Data-API gate-before-RPC fast rejects for positionless pools, bounded HTTP `getSignatureStatuses` confirmation polling (no unmetered WebSocket handshake), and a measured >=50% total wire-byte reduction proof on both `paper-rotation` and `live-bidask`.
