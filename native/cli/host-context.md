# Root invocation observation

The CLI owns the `HostInvocation` service. A future shipping adapter must
retain the current root descriptor and use one monotonic clock for the entire
call. The tuple of loan, device and inode identifies a live root within that
adapter. A path spelling cannot establish identity. Acquire and recheck the
descriptor and current root before returning each sample. No argv or JSON
decoder constructs these records.

Use the Provider owner's `selection.resolve` for doctor inputs, in flag,
landofile, environment, config and default order. Preserve its handling of
captured/disabled environment and refuse unknown losing inputs. Map the
resolved ID and source to `HostSelection`. Query the registry for exactly
that winner and preserve Unknown, LoadFailed and positively established
Absent as separate states. The seam checks the registry ID on both samples.
No registry acquisition is installed by this change.

An endpoint handle is an adapter-local reference to an already admitted
Docker read transport. The adapter must own the endpoint and confirm its
identity on recheck. It must reject ambient fallback, redirects and endpoint
substitution. This seam accepts no endpoint address and opens no connection.
Known absence permits the no-transport branch. Unknown and load failures
refuse. The five-second cap is provisional and starts before observation.
Use the returned remaining time to bound the transport, then recheck before
publishing any result. A production adapter must independently bound
observation latency and cancellation.

SDK admission has a separate prerequisite. Derive the SDK root identity
from an independently verified root and the owner identity from verified
command ownership. Bind the approval snapshot to those identities and use
the named scope from the declaration. A provider observation or endpoint
handle grants neither host nor plugin trust. Keep admission unverified
until the host has both trust decisions. Never pass a resolver or input
values through this interface.

The synthetic layer exercises the same binding entry point that a future
root adapter would supply. The normal CLI has no service layer or dispatch
change yet. This preserves startup and refusals while the registry, endpoint
transport and trust acquisition owners complete their parts.

## Linux provider diagnostic

`lando doctor --provider=docker --format=json` exposes the provider section.
The rootless Docker endpoint is the current user's `docker.sock` in a
canonically spelled, same-UID, mode-0700 `XDG_RUNTIME_DIR`. The adapter
requires complete startup names, explicit telemetry opt-out and verified
absence of admitted configuration, data, cache, plugin and app inputs.
It does not discover host Docker contexts or accept a socket URI. Neither
an absent socket nor a failed connection proves an absent provider.

The host supplies a descriptor-backed endpoint and anchors its lookup in
the retained directory. It compares cwd and endpoint identity before and
after the read. The provider read receives the fresh remaining monotonic
budget. Its request and negotiation retry share that budget. Provider reports
omit identity evidence on this route. The report covers only the provider
section. Other doctor profiles retain the native refusal.

Linux links the pinned llhttp Docker-info transport. macOS and Windows use
a fail-closed link stub. Non-Linux packaging and live daemon conformance
require independent qualification.

Each visited directory checks all six YAML/TypeScript layers before its
regular, non-symlink `.lando.stop` boundary. A marker of uncertain form
refuses. Worktree overrides use the local layer. The required absence of
the selected data root excludes its scratch and global roots.

Checks compare descriptor identity, canonical names and socket metadata
at observation time. The Unix connect still resolves a pathname relative
to the pinned runtime directory. A same-UID peer can replace and restore
the socket or project markers between checks. The samples do not provide
atomic identity or authenticate the server. Live hostile-peer admission
needs a connected-handle transport and peer identity verification.

Configure verifies the checked-in llhttp 9.5.0 release archive against the
provider stager's SHA-256 and copies only the reviewed parser files. Builds
perform no dependency download. Linux packages install its MIT notice under
`licenses/llhttp/LICENSE-MIT`. The standalone provider package remains
independent.
