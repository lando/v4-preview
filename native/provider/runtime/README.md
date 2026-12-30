# provider_runtime

Native container provider for `plan.AppPlan` on Podman (libpod v6 routes) with
the Docker API shape kept behind the same request layer. This package lives at
`native/provider/runtime` and is named `provider_runtime` while the existing
staged `provider` package (`provider/lib`) still serves CLI read-only
observation; migration will move that package name and delete the staged copy.

## Modules

- `model.blood`: pure naming, labels, network membership, store selectors and
  ownership predicates (`container_labels_owned`, `network_labels_owned`,
  `volume_labels_owned`).
- `client.blood`: engine HTTP calls, label decoding, helper directory
  preparation, tar writer, and the typed `Request`/`Response` boundary over
  `engineapi`.
- `resources.blood`: network/volume ensure, image inspect/pull, derived image
  builds from plan build steps and acquisitions.
- `lower.blood`: private file copies, mount lowering, healthcheck encoding,
  create fingerprint, and the `POST /containers/create` body from the plan plus
  image facts.
- `runtime.blood`: container create/replace/start, dependency order, health and
  completion gates, `apply`, `stop`, and app-phase build steps.
- `ops.blood`: exec (captured and stdin-attached duplex), logs (multiplex
  decoding), removal, and observation.

## API

Mutating requested-state entry points take admitted plans:
`apply(client, plan.ExecutablePlan, control)` and backend wrappers
`stop/remove/exec_command/open_logs/inspect_service(client, plan.AppliedAppPlan, ...)`.
The dev entry (`provider/dev`) runs them for verification and is not part of
the shipped CLI.

## Ownership before mutation

Stop, replace and remove inspect labels before changing anything. Container,
network and volume labels must match the plan id, app root, data root, owner key
and (for volumes) the ownership-complete selector. A missing or foreign proof
fails with `Failure.Refused` before any delete or stop. Shared data-root
network and global cache volume classes use their own label pair.

## Build acquisitions

Build steps with `acquisitions` (`kind: "file"`, `sha256`, `path`, `contextName`,
`executable`) are loaded from `<acquisition_root>/<sha256>`, verified against
their digest, copied into the derived build context and surfaced with `COPY`.
The real acquisition producer (remote source fetching and caching) is a narrow
external input here; `Client.runtime.acquisition_root` names the prepared store.

## Known gaps

- Docker dialect shares request paths but has not been exercised live; it is
  covered only by recorded-shape reasoning and should get recorded response
  tests.
- Authored `artifact.build` / `inlineBuild` Dockerfile builds are refused before
  mutation.
- Compose knobs are limited to restart, shm_size, stop signal/grace and labels;
  other knobs are not yet lowered and must be added before claiming full config
  parity.
- Session mounts and environment from the host-proxy and ssh-agent workstreams
  are intentionally absent until those services are wired.
- Create fingerprint projection is a stable subset, not yet byte-identical to
  the reference `v5:` digest.
- Followed logs are single-stream; multi-service follow needs a multiplexed
  poller over several `LogFollower`s.
