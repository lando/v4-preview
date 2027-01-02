---
title: Telemetry Event Inventory
description: The canonical, in-repo inventory of every telemetry event Lando records, kept in sync with telemetry/src/inventory.ts.
---

# Telemetry Event Inventory

Lando records the update outcomes, use of deprecated features, and template publication attempts listed below. Use this inventory to check each event's allowed fields, types, values, source trigger, and recording scope. CLI-only events are recorded by CLI runs; library-eligible events can also be recorded when an embedding host enables telemetry.

The machine-readable source of truth lives in [`telemetry/src/inventory.ts`](../../telemetry/src/inventory.ts). The `check:telemetry-inventory` gate fails when code records an event that is not declared there, and a consistency test fails when this document drifts from it. Adding a telemetry event therefore requires editing the inventory module **and** this document in the same change.

Related reference schemas: [telemetry config](../reference/schemas/telemetry-config.mdx) and the [`deprecation-used` event](../reference/schemas/deprecation-used-event.mdx).

## Defaults, opt-out, and retention {#defaults-and-retention}

Telemetry is fire-and-forget: recording never blocks command completion, never changes the exit code, and is dropped rather than delaying shutdown. CLI mode defaults telemetry on; library mode defaults it off unless the embedding host opts in. Disable it with `LANDO_CONFIG__TELEMETRY__ENABLED=0`, the `telemetry.enabled` config key, or `lando config telemetry off`. Check the effective setting with `lando config telemetry status`.

Every payload is redacted before it is buffered or dispatched: fields are allowlisted to the inventory below and free-string values are scrubbed of paths, hostnames, URLs, credentials, email addresses, UUID-like identifiers, and tokens. The full redaction rules and the retention policy (what is retained, where, who can access it, and when raw and aggregated data are deleted) live in the canonical [telemetry redaction and retention policy](./retention.md).

## Always-on runtime health events

None. The transport drains a bounded in-memory queue into registered sinks and emits no always-on runtime health event (no heartbeat or liveness ping) of its own. The only events recorded are the ones listed below.

## Events

### `update-outcome`

- **Owner:** `@lando/core`
- **Trigger:** `telemetry/src/events.ts:recordUpdateOutcomeTelemetry (via lando update)`
- **Scope:** CLI-only

Records the categorized result of a `lando update` self-update attempt. Emitted once per update run, including failures.

| Field | Type | Allowed values | Description |
| --- | --- | --- | --- |
| `version` | string | (any) | Currently running Lando version. |
| `targetVersion` | string | (any) | Version the update attempted to install. |
| `channel` | string | `stable`, `next`, `dev` | Release channel the update resolved against. |
| `platform` | string | (any) | Host platform key (e.g. linux-x64); not a hostname or path. |
| `outcome` | string | `success`, `signature_failure`, `launch_probe_failure`, `permission_failure`, `network_failure` | Categorized update result. |

### `deprecation-used`

- **Owner:** `@lando/core`
- **Trigger:** `engine/src/deprecation/telemetry.ts:DeprecationTelemetry.layer (from DeprecationService events)`
- **Scope:** Library-eligible

Records use of a deprecated public surface. Consumed from the runtime event bus and forwarded through the Telemetry service rather than a parallel reporter.

| Field | Type | Allowed values | Description |
| --- | --- | --- | --- |
| `kind` | string | `command`, `flag`, `arg`, `tooling-task`, `recipe`, `recipe-prompt`, `landofile-key`, `config-key`, `env-override`, `schema`, `schema-field`, `event`, `event-field`, `render-event`, `service-type`, `service-feature`, `route-filter`, `provider-extension`, `manifest-field`, `manifest-contribution`, `plugin`, `export`, `tagged-error` | Deprecated surface kind. |
| `id` | string | (any) | Stable identifier of the deprecated surface (not user data). |
| `since` | string | (any) | Version the surface was deprecated in (semver). |
| `severity` | string | `info`, `warn`, `error` | Declared deprecation severity. |

### `template-completion`

- **Owner:** `@lando/core`
- **Trigger:** `core/src/cli/templates/lifecycle.ts:observeTemplatePublication`
- **Scope:** CLI-only

With telemetry enabled, Lando records an attempt to write template files through `lando create`. CLI-only scope also includes the `apps:create` tool when you explicitly allow it in `lando mcp`. Embedded library calls never record `template-completion`, even when the host enables telemetry.

Lando skips this event for previews, descriptions, and validation. It also skips runs that stop before writing because you declined consent, a policy check failed, or a requirement was missing.

Read `stepKinds` alongside `outcome`. A successful `--add` run can report an empty list when all files are already in place. Failed and interrupted attempts always report an empty list, so you can’t tell from this event whether any files changed. The payload excludes paths, answers, file contents, and error text.

| Field | Type | Allowed values | Description |
| --- | --- | --- | --- |
| `sourceKind` | string | `bundled`, `local`, `git`, `npm`, `archive`, `plugin`, `index` | Template source category. |
| `stepKinds` | string[] | `files`, `lando` | Kinds of writes confirmed by this publication: files and Lando parts. Empty when none are confirmed. |
| `outcome` | string | `success`, `failure`, `interrupted` | Terminal publication outcome. |
| `templateId` | string | `drupal-module`, `full-stack`, `ghost-theme`, `hugo`, `mailpit`, `mean`, `node-postgres`, `plugin`, `rails`, `redis` | Known packaged template ID, present only for a bundled source. |
