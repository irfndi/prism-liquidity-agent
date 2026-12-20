---
"prism-liquidity-agent": patch
---

Proposal reject is now bound to the reviewed row, like approval already was: added `rejectProposalIfReviewed`, an atomic conditional UPDATE keyed on `(proposal_id, status='pending', proposed_at, expires_at)`, and the `prism reject` CLI now uses it instead of a status-only update after a stale read. A proposal deleted and recreated under the same id can no longer be rejected by a review of its predecessor; on a lost race the CLI re-reads the row and reports `not_found`, `not_pending`, or the new `superseded` code truthfully. Rejecting a stale pending row stays allowed (freshness gates approval only). Closes #626.
