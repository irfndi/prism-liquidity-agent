---
"prism-liquidity-agent": patch
---

BR 33: fetch large account slices as `base64+zstd`, cutting the wire bytes of
the dominant DLMM bin-window reads by ~80% with no behavior change.

Bin arrays are mostly zero padding, so the server-side zstd payload of a
±20-bin window slice is 3-10× smaller than the base64 of the raw slice. The
JSON-RPC batch path now requests `base64+zstd` for every slice at or above
1 KiB (bin-array windows, position liquidity-share arrays), inflates the
payload with the same exact-length validation as before, and keeps plain
base64 for the tiny slices (6 B active-bin slice, 8 B position range tail)
where a zstd frame would cost more than it saves. A provider that ignores or
refuses the encoding is handled once: the payload is decoded per its own tag,
a failed batch is retried a single time on base64, and a process-wide latch
then keeps every later slice read on base64, so an unsupported endpoint pays
one round-trip rather than one per pool per cycle.

Three fallbacks keep the change invisible when a provider disagrees. A
transport failure on one bin array of a boundary-crossing window still
propagates to the SDK path instead of decoding as an absent account (an absent
account zero-fills that array, which reported an incomplete window as known
reserves). An encoding refusal is no longer mistaken for a batch-protocol
capability gap, so a single-endpoint profile keeps batching its downgraded
retries instead of disabling batches for the rest of the process. An
undecodable frame is rejected and retried on base64, never served as data.

Measured: a whole 40-pool scan cycle through the real adapter drops from
383,396 B to 76,089 B (80.2%) with the request count unchanged; live mainnet
spot checks were 8,129 B → 826 B on an idle pool and 8,129 B → 2,793 B on a
stocked one. `bench/br33-bin-window-zstd.test.ts` proves the reduction against
a frozen fixture, and the encoding-latch and payload-tag fallbacks; the three
failure paths above are pinned by `bench/br33-zstd-fallback.test.ts` and
`bench/br33-zstd-corrupt-frame.test.ts`.
