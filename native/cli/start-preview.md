# Offline static app start preparation

The Linux root CLI accepts `app:start --dry-run --format=json` and the
equivalent `start` alias for its supported literal Node app subset. The app
planner validates the desired service graph. It keeps declaration order for
the response and computes prerequisite-first order for lowering. The opaque
desired model retains service declarations and dependency conditions.

The runtime endpoint and durable applied-state record are separate
observations. The route requires the selected local Podman endpoint to be
absent and keeps service actions `unknown`. It accepts an absent data root,
an owned data root with only an empty prefix of the expected record path,
or a current-version empty Podman record of at most 256 bytes.

The route also accepts a stock version-28 Podman receipt of at most 32 KiB
for one canonical app whose sole Node service declares only its type.
This projection checks the app, data-root and owner identity, provider,
primary and only service, reference image and canonical source. Both samples
require that the project has no `package.json`, `.yarnrc.yml`, or `node_modules`.
The stock root home and node_modules shadow are the only admitted service
data stores. The required stock shared Node package cache must have its
canonical name, mount, and companion inline mount. It is classified as a
cache. A matching record leaves no recorded-only service or mounted data
store in this scope.
The preview does not read service state, decode opaque environment or inline
mount contents as inputs, or report names derived from the receipt.

The record path is
`plugin-state/@lando/provider-podman/applied-plans.json` below the explicit
data root. State directories must have mode 0700 or 0755, and the record must
be a single-link 0600 regular file. A matching stock receipt may coexist
with the store's owned empty `locks` directory, whose identity is also
sampled. Active locks, other additional state, legacy records, foreign or
ambiguous identity, and unsupported receipt shapes cause refusal. A recorded engine identity may be absent or describe
the same already-admitted default local Podman socket. Its fingerprint is
recorded metadata. It conveys no authority to contact the engine or
change state. Version mismatches
require a separate explicit migration path. Receipt bytes and writer text
stay internal.

Approval and expression refusals continue to require an absent data root.
The command does not inspect an approval registry, load named environment
values or secrets, or open the requested outside bind. It takes two bounded
observations of source identity and contents, project and isolation roots,
the runtime endpoint, and the applied record as applicable. This detects
observed changes. It cannot make a multi-path snapshot atomic, including
against concurrent changes by the same user.

Live start still needs admitted lowering to executable SDK requests,
authenticated provider observations binding resources to the app, consent
revalidation, and a provider-owned realization and durable commit protocol.

## Reproducing the stock receipt comparison

The fixture runs the pinned upstream planner with its stock service-lando
contribution, declared offline Linux Podman capabilities and a synthetic
host account. It writes the receipt through the actual version-28 store.
Test-only corruption modes modify only disposable receipts after a stock
write to exercise incompatible payload refusals.

From the repository root, set `upstream` to the absolute path of the pinned,
bootstrapped reference checkout with its compiled CLI. Compile the writer
outside that checkout:

```sh
stage=$(mktemp -d /tmp/lando-stock-writer.XXXXXX)
cp native/acceptance/upstream-ts/write-stock-node.ts "$stage/"
for input in node_modules engine sdk; do
    ln -s "$upstream/$input" "$stage/$input"
done
(cd "$stage" && bun build --compile ./write-stock-node.ts --outfile "$stage/write-stock-node")
python3 -B native/test-start-stock.py native/dist/lando "$upstream" "$stage/write-stock-node"
```

## Selected Hugo web preview

An unchanged expanded Landofile produced by the bundled Hugo init supports
`app:start --service=web --dry-run --format=json` and the `start` alias.
The split `--service web` spelling also works. Admission checks the exact
stock expansion using the same renderer as init and a public app name of
at most 40 characters. The comparison covers the Landofile bytes.
Edited recipes, recipe ID shorthand, unscoped Hugo starts, and selections
other than web fall outside this profile.

The app planner selects web from the bundled desired graph. The provider
descriptor supplies the selected service facts. The preview keeps the same
bounded, repeated source, endpoint and state observations as offline Node
start. A missing or empty Podman receipt can support the preview. A
populated Hugo receipt requires a separate scoped join and refuses here.

The result reports one unknown service action and an unavailable runtime.
It leaves the builder untouched. Image identity, launcher execution, mounts,
routing, engine observation and consent remain separate preparation and
execution prerequisites. No file in the project is published or changed.

To check the path, compile the pinned writer as described above and run
`python3 -B native/test-start-hugo.py native/dist/lando "$upstream" "$stage/write-stock-node"`.
The comparison initializes disposable projects through native create/init or
pinned upstream init, and tests a populated receipt produced by the actual
stock planner and upstream store with offline Podman capabilities.
