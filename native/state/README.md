# Native state package

`state` owns Lando roots and derived paths, the installation config, durable
versioned stores, locks, declared transitions, and the app registry.

## Roots and environment

`Env` is a snapshot of `KEY=VALUE` pairs. `paths.blood` resolves the host and
the platform defaults from that snapshot; `overlay.blood` ports the friendly
and generic `LANDO_CONFIG__` overlays, including conflict detection and
whole-value key rules. `config.blood` reads `config.yml` and lexical
`config.d/*.yml` drop-ins, merges them with the environment and host layers,
and resolves roots with attributed origin (`ColdSetting`).

`lint_host.blood` consumes this package instead of a closed environment-name
allowlist. Ordinary shell environments are accepted, `LANDO_*` settings take
effect, and malformed or conflicting installation settings are refused.

## Durable formats

Lando 4 is unreleased, so native-only buckets are new. The native store reads
both text envelopes (`{"version":N,"writtenBy":...,"data":...}`) and binary
`LSB1` frames written by the TypeScript store, and writes the same text
envelope shape. A newer or unknown version is refused unless the bucket
declares `discard_newer`; it is never silently misread.

Deliberate compatibility decisions:

- `provider-lando/setup-state.json` and `runtime/run/podman.pid*` keep the
  TypeScript shapes so the TypeScript CLI accepts a native-managed runtime.
- `plugin-state/@lando/provider-lando/runtime-generation.json` and
  `runtime-shutdown.json` use the same envelope and payload shapes.
- Native-only `registry.json` and `applied/<id>.json` buckets are version 1
  text envelopes with native payloads. The TypeScript build has no reader for
  those payloads yet; they are not shared with it until a reader is specified.

Modes: files default to 0644 narrowed by the umask, replaced files keep their
mode, private state and secrets use 0600, directories use 0755 (private 0700),
and the process umask is never changed.

Locks are one advisory file per bucket (`flock`), holding a diagnostic JSON
record with holder pid and token. The OS lock is authoritative; a stale record
after a killed holder does not block acquisition and is reported while waiting.
