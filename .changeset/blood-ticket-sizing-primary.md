---
"prism-liquidity-agent": minor
---

Make the `ticket-sizing` Blood kernel primary for the effective min-ticket gate (`belowEnterMinTicketEffect`), deleting the duplicated TypeScript `belowEffectiveMinTicket` oracle after migrating the live rotation, replay (`decide-pool`), and small-book experiment callers. Off-ppm-grid `MIN_ENTRY_SIZE_PCT` inputs stay on the exact TypeScript path; the worker-absent failure policy keeps the gate on the existing integer effective-min helpers (fail-open on absent/non-finite inputs, with a rate-limited primary-fallback warning), and fixtures/parity/tests remain as the frozen oracle.
