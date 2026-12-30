# Offline static app start preparation

The Linux root CLI accepts `app:start --dry-run --format=json` and the
equivalent `start` alias for its supported literal Node app subset. The app
planner validates the desired service graph. It keeps declaration order for
the response and computes prerequisite-first order for lowering. The opaque
desired model retains service declarations and dependency conditions.

The runtime endpoint and durable applied-state record are separate
observations. The route requires the selected local Podman endpoint to be
absent and keeps service actions `unknown`. It accepts an absent data root, an
owned data root with only an empty prefix of the expected record path, or a
bounded current-version empty Podman record. The record path is
`plugin-state/@lando/provider-podman/applied-plans.json` below the explicit
data root. State directories must have mode 0700 or 0755, and the record must
be a single-link 0600 regular file of at most 256 bytes. Any additional
state, including locks and legacy records, causes refusal. Version mismatches
require a separate explicit migration path. Receipt bytes and writer text
stay internal.

Approval and expression refusals continue to require an absent data root.
The command does not inspect an approval registry, load named environment
values or secrets, or open the requested outside bind. It takes two bounded
observations of source identity and contents, project and isolation roots,
the runtime endpoint, and the applied record as applicable. This detects
observed changes. It cannot make a multi-path snapshot atomic, including
against concurrent changes by the same user.

An empty record only establishes the absence of a recorded realization in
this profile. Live start still needs admitted lowering to executable SDK
requests, authenticated provider observations binding resources to the app,
consent revalidation, and a provider-owned realization and durable commit
protocol.
