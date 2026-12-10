# Schema compatibility exceptions

Each exception file lets `bun run check:schema-compatibility` accept reviewed breaking or unknown schema changes. Names must start with a lowercase letter or digit, contain only lowercase letters, digits, `.`, `_`, and `-`, and end in `.json`. Any other `*.json` name fails the check.

An approval is one exact change (`fingerprint` and `changeKind`) at one exact location (`surface` and `path`). A location already approved at the base accepts nothing; a file can contain both live and inherited locations.

`bun run fix:compat-exceptions` writes one draft for changes that need review. An empty `justification` accepts nothing; fill in only that field. The command deletes stale drafts and justified files whose path and parsed content match the base. It never edits justified files.
