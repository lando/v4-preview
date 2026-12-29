# Legacy engine identity observation

`observe(dialect, data)` projects an already decoded and independently sourced
`/info` value into opaque evidence. It exposes the evidence source and the
existing lowercase SHA-256 fingerprint of the JSON tuple. Docker contributes
its engine ID. Podman contributes its hostname and graph root across both API
dialects. The Docker-compatible observation selects Podman when the
`BuildahVersion` property is present, including null, and has no ID fallback.

`compare(left, right)` distinguishes Docker ID agreement/change, Podman legacy
tuple agreement/change across both Podman dialects, mixed engine kinds, and
unknown observations. Agreement gives no assurance of storage continuity or
custody. A Podman hostname change can change the tuple without moving storage.
Replacement storage can reuse the same hostname and graph root. An ID match can
also survive a copy. This package grants no lifecycle authority.

The caller chooses the dialect and supplies decoded JSON with its own raw body
size, parse depth and duplicate-key policy. Blood 0.0.26 copies the selected
`host` and `store` subtrees before checking their shape. The raw payload bound
is required even when those objects supply no evidence. This projection bounds relevant
objects at 4,096 fields and strings at 4,096 UTF-8 bytes. Missing, empty,
ill-typed or oversized required input yields no evidence. It excludes endpoint
labels, raw identity fields, credential handling, persistent records and
migration. No assumption about #4426 is required.

The Blood unit tests exercise comparison categories. `graph/reference.sh`
compiles the test-only stdio caller and the actual TypeScript readers, compares
fingerprints and provenance across controlled inputs, and checks native size
limits separately.
