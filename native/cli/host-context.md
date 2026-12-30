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
