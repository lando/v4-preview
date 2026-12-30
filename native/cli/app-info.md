# Scoped app info

The JSON app info entry point admits a pinned canonical static project.
Its startup profile requires absent configuration, cache and plugin
roots. The canonical data root may be absent or an owned directory
without installed plugins. Named environment and secret inputs, binds,
hooks, local overrides and unknown configuration refuse before endpoint
acquisition. Endpoint overrides are inert.

For Docker the root adapter verifies the same private rootless Unix socket
as doctor. The current cwd descriptor must match the device and inode in
the pinned canonical source header. Source, startup roots, socket metadata
and the monotonic budget are rechecked before output. These observations
share doctor's pathname replacement limitations.

The bounded Docker app reader verifies a stable engine identity and
checks the app, project root and configured data root labels. This route
has no validated applied record. It uses ObserveSelected and describes
results only as selected-endpoint observations. An empty service array
means that endpoint reported no matching rows. It does not establish
absence on other engines or app state in persisted records. Only declared
service names and projected status fields appear in the result. No
container identifiers, fingerprints, socket paths or raw replies are exposed.

The captured Podman case retains ProviderUnavailableError for capabilities
with exit status 1. Its native message omits the socket path and nested
transport cause because no Podman endpoint was contacted.

Podman uses `$XDG_RUNTIME_DIR/podman/podman.sock` under the admitted
private runtime directory. The host retains and rechecks the owned Podman
directory descriptor and socket metadata. Endpoint override names refuse
the Podman read. Docker diagnostics and app reads keep their existing
endpoint selection. The Podman reader requires rootless server evidence
and checks its private tuple across the bounded observation. This weak
evidence supports only selected-endpoint service rows. It cannot satisfy
a recorded fingerprint or prove applied ownership or storage continuity.
