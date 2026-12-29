# Borrowed installed metadata for completion

This optional adapter has no default dispatch or package grant. It consumes
four open directories and the host's expected names. It never resolves roots
from arguments, environment, cache contents or plugin metadata. The binding
table and argument decoder in test.c and test.blood.in are test-only.

## Integration contract

1. On a trusted host thread, call lando_offer(roots, app). Supply system,
   user data and app/.lando in that order plus a separate current app anchor.
   Each LandoAnchor contains a borrowed fd, canonical path, expected device and
   inode from independently validated custody. Keep all four descriptors,
   strings and structs immutable until close. Do not nest, switch threads or
   reuse this session across requests. A failed offer invalidates the session.
   Call lando_close on abandonment. No descriptor ownership transfers.
2. Stage acquire.blood with discovery, the capability-free SDK dependency,
   observe.c, pinned.h and session.c. Bind only the four Registry FFI symbols. Supply
   trusted Roots with a complete installation observation, the independently
   resolved app path, occupied spellings and disabled owner names to
   acquire_installed(paths, app, occupied, disabled). The function closes
   its session on every normal return. The host must guarantee consistent
   policy and catalog inputs for this request. Unknown policy means skip it.
3. None means unknown across the installation. Suppress installed suggestions.
   Some(view) binds the app and contains the SDK selection with provenance
   and a list of scopes where a registry was observed absent. A present {}
   is complete. A missing anchor, including .lando, is unknown. Use the
   view immediately for display only. The test uses the pinned SDK command
   conversion and discovery's fresh-only protocol, which checks app identity
   again. No help loading, module import, execution authority or cache writes.

The underlying Linux reader requires openat2, procfs and eligible same-user
local directories. Other backends refuse. Each scan permits three 32 KiB
registries, up to 32 packages per scope at 16 KiB each and 256 KiB overall.
Paths in registrations are equality checks only. Both traversals must agree
on raw documents including absence. The reader retains both receipt sets
through SDK selection and rechecks file, parent and anchor identities before
returning. A changed unrelated or shadowed package can invalidate the whole
result. There is no atomic snapshot or guarantee against changes after the
last check. The SDK digest alone cannot establish freshness or authority.

Shipping still needs a trusted host to supply and retain all four identities,
verify ancestry, local filesystem and current app policy, and coordinate
installation changes if atomicity is required. Cache and cwd discovery remain
separate path-based operations. The fixture uses only private disposable
roots and a prebuilt index. No live host has been admitted.

## Verification

Run python3 -B verify.py /path/to/reference/source as a non-root Linux user
with the prerequisites in ../README.md. One release binary exercises two
independent sets of inherited handles and the pinned compiled reference.
The scratch build wraps only lando_close to pause after SDK selection.
The Python parent edits the synthetic files at that barrier. The adapter
has no write operation. Run ../check.py separately for low-level controls.
