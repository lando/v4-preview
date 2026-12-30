# Default empty app destroy preview

The native Linux CLI supports the exact JSON dry-run request for a static
app in the current directory. The release binary never acquires a provider
transport for this route. It uses the existing pinned canonical source reader
and requires the config, data, cache and system plugin roots to be absent.
The two samples check that the roots, source identity and source bytes agree.
They cannot make concurrent filesystem observations atomic.

Only a single canonical YAML file with a literal name and type-only services
is in scope. Existing state, alternate layers, hooks, dynamic config, other
flags and uncertain observations refuse. Endpoint variables in the captured
upstream profile are accepted by name only. Their values have no effect.

The provider ordering and default actions follow the upstream TypeScript
capture in `native/acceptance/upstream-ts`. The preview retains snapshots and
checkpoints. Empty recorded inventories come from absence of installation
roots. Runtime state stays unknown. The four deferred checks remain deferred.
