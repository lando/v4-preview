# Existing-project transaction model

Run `./build.sh` and `python3 -B -m unittest -v test_transaction` from
`native/templates`. The test compiles an isolated Blood 0.0.26 probe in a
temporary directory. Only the probe has Stdio. The model is a pure function.
Neither ships with the preview or creation executable. No host writer,
project reader, plugin, script or service is available to the model.

## Protocol

Use the synthetic examples in [test_transaction.py](../test_transaction.py).
The input is one compact JSON object up to 128 KiB. The required fields in
order are `action`, `reviewed`, `current`, `decision`, `scope` and `fault`.
Each state contains an anchor starting with `fixture-`, a generation, a
pending flag, four ownership labels and a [preview snapshot](../PREVIEW.md).
The anchor represents a particular fixture independently of the basename.
The project must be owned by `project`. Its .lando directory, root and
fragment must be owned by `project` or explicitly `missing`, consistent with
the file inventory. A matching fragment never overrides a foreign owner.
A pending operation blocks review. No other template or extra file is accepted.

1. For `review`, supply the same state twice, empty decision and scope,
   and fault `none`. The response includes the ordinary preview. Its scope
   binds a versioned files-only domain, the bundled declaration pin, the
   exact state and the full preview including read conditions and receipts.
   File order is significant. The scope is a correlation key anyone can
   recompute. The model cannot authenticate an approver or grant permission.
2. For `simulate`, supply that scope and `approve-fixture-files`. The model
   recomputes the proposal. It accepts no caller-provided writes. It stages
   the fragment then the root on a private copy, skipping unchanged paths.
   An existing root keeps its mode. The complete current state must equal
   the reviewed state, even for a no-op or a rollback. Drift returns only
   an error so the caller retains its own current state.
3. A changed result advances the generation once and must pass a second
   preflight with no remaining edits. A repeat with fresh review returns
   `unchanged` without advancing. The maximum generation is 4,294,967,295.
   Faults `after-fragment`, `after-root` and `before-swap` discard the private
   copy. Rollback returns the original state with no committed receipts.
   A fault naming an absent stage is refused.

Every response declares `fixtureOnly=true` and `applyEnabled=false`.
The caller may discard or reuse synthetic states. A stateless function
cannot prevent replay of an old state, verify real directory identities
or ownership, observe concurrent writers, take locks or recover crashes.

The reference uses `core/src/cli/templates/files.ts` and
`managed-file/src/batch-recovery.ts` for locked publication and durable
recovery. Discarding a private copy only models a failure before publication.
A real operator must separately establish authority and consent under
`engine/src/templates/consent-policy.ts`. The reference's bundled exemption
does not supply the explicit simulated decision required here.

## Separate Linux filesystem probe

Run `python3 -B -m fixture.disk.check` from `native/templates` with the
normal build tools and Bubblewrap at `/usr/bin/bwrap`. This opt-in Linux
x86-64 test needs user, mount, PID and network namespaces, tmpfs and
`renameat2`. It fails if isolation or a required primitive is unavailable.
It is outside the release workspace and the ordinary test suite.

The runner builds a temporary Blood executable with one C test service.
It mounts the binary and system libraries read-only, creates a private
1 MiB tmpfs at /tmp and runs with an empty environment, no stdin, no
project mount, no external network and no effective capabilities. The
runner is trusted to create a fresh mount. PID 1, filesystem and loopback
checks in the probe are additional guards. Never run the binary directly.

There is no destination, plan or file input. For each fixed case the
probe creates a new private directory and seeds only a synthetic shop.
The only project leaves are `.lando.yml` (0600) and either
`.lando/redis.yml` or `.lando/mailpit.yml` (0644). All reports are
fixture-only JSON lines. The driver checks change order, paths, actions,
modes, lengths, added lines and captured reference digests. An unexpected
failure reports the case and a diagnostic code and ends the namespace.

| Present mask | Seed | Successful publication |
| --- | --- | --- |
| 0 | Plain root | Exchange complete directories, fragment then root receipts |
| 1 | Plain root and fragment | Exchange only the root file |
| 2 | Root with include | Insert only the fragment directory with no replacement |
| 3 | Linked pair | No operation or receipts |

For each of the six changing cases, fault 1 tests exclusive leaf creation
against a symlink, 2 rejects a linked directory, 3 observes an occupied
no-replace destination, 4 reverses a completed rename, 5 checks a substituted
directory identity and 6 removes the staged source before the ordinary
rename call. Fault 0 is success. Fault cases emit no receipts by design.
The probe independently verifies the final bytes, modes, single links,
untouched leaf inodes and empty scratch mount after cleanup.

These are deterministic, single-process checks on a private tmpfs. Fault 3
exercises no-replace semantics even for shapes that normally exchange.
Identity checks and reversible renames cannot establish cross-process
authority, race safety, durable journals or crash recovery. An unexpected
failure relies on namespace teardown. No plan is authorized for a host project.

### Pinned reference creates

Run `python3 -B -m fixture.disk.compare` from `native/templates` with
`LANDO_TEMPLATE_REFERENCE` set to the absolute path of the previously
compiled Linux x86-64 TypeScript reference used at
`75f8ba63a59282e02388ad3465c62710cfe76392`. The runner checks the copied
executable's SHA-256 against
`80f3adcf66fb9a8971cd01d6fd3caa59fa92f8d86e74fddb3b38ec5e0b58b348`.
A different build or wrapper fails before launch. This local artifact is
not distributed here. The test has no download or fallback.

The fixed shop input comes from the Redis repeat and Mailpit node-app
guide cases. The runner tests the default instance only, for all four
masks above. It seeds the repair and repeat inputs with output from the
first real reference create. A separate disposable tmpfs namespace holds
the reference projects. The supervisor verifies isolation before using the
shared fixture environment with fresh roots, disabled telemetry and provider.
There is no command argument for a project, template or plugin.

* **Plan.** Compare the full bundled `create <name> --add --no-interactive
  --format=json --dry-run` result to the frozen native preview after checking
  the two absolute project paths and reducing them to the basename. Check
  both preconditions and unchanged input content and metadata.
* **Reference disk.** Run the same reference command without `--dry-run`.
  Require exempt consent, no start and the exact planned file receipts
  excluding dry-run-only added lines. Compare the resulting file bytes and
  modes with the preview, including unchanged leaf identity. Both starters
  use declarative Lando and message steps. No executable steps are allowed.
* **Native disk.** Run the unchanged, closed-input probe above in its own
  namespace and match its successful receipts including added lines to
  those plans. The probe checks bytes and modes against its own native
  transaction model before cleanup. No reference output enters the writer.
  Directory permissions are private fixture policy and are outside the
  file-mode comparison.

This covers eight reference creates and eight successful native fixture
outcomes, including two no-ops. It does not enable production routing,
authorize a project, or establish general consent or ownership parity.

### Read-only CLI bytes

With the same pinned local reference, run
`python3 -B -m fixture.disk.preview` from `native/templates`. This is a
separate test executable. It runs no reference create without `--dry-run`
and never launches the transaction probe. Both children receive the exact
argv `create <redis|mailpit> --add --no-interactive --format=json --dry-run`
in the same private shop directory. Compare exit status and both streams
byte for byte, including absolute paths, field order and the final LF.

The CLI probe uses four disposable inputs per template. Its only seed
from the first dry run is the digest-checked fragment text for two later
inputs. It reads only the fixed shop directory and optional fragment
directory via no-follow directory descriptors. It requires private
directories, owner and file mode checks, single links, exact inventories,
bounded reads (1,024 bytes per file), and matching metadata on recheck.
A snapshot must match again after each dry run. Eight unsafe acquisitions
are rejected before running either child. Fourteen additional probe cases
check attempted apply, an extra flag, wrong root, missing and stale inputs,
invalid UTF-8 and excess bytes.

Six more layouts per template exercise the standalone Stdio planner.
The supervisor compares the full result after reducing the two absolute
paths to the project basename, then checks each proposed body against
the reference digest and byte count. These twelve checks compare plans,
separately from the eight byte-for-byte CLI comparisons.

The pure Blood projection consumes argv and an observation, with an 8 KiB
stdin limit at the test entry point. It has no filesystem service. A path
in the supplied observation does not establish identity or authorize any
operation. The shipping config reader folds authored layers and does not
supply this inventory, file modes, link counts or anchor identity. A live
reader would need to establish the authority and stability of the selected
root and its contents independently. No shipping route is added here.

Neither official workflow in `native/acceptance/cases.py` exercises this
preview. `flow/cache` requires cache refresh and completion. `flow/edit`
requires empty recipe initialization and local configuration changes,
reads, a dry run and error handling. The eight comparisons add no successes
or rows to the official matrix.

### Empty initialization contract

Run `python3 -B -m fixture.disk.init` with the same pinned local reference.
It alone publishes in private tmpfs. The Blood probe has no filesystem grant.
For `init . --recipe=empty --name=shop --yes --format=json` it projects
one fixed plan with a captured producer identity. The harness pins the
declaration separately, checks actual bytes, mode and preservation, and
constructs the expected CLI envelope using the observed fresh UUIDv4.
The repeat is a conflict, including when the bytes already match.

The add transaction requires an existing root and cannot publish this
create-only batch. Blood tests model review, stage validation, cancellation
and uncertain settlement. They establish no lock, journal, recovery,
authorization or publication. Only a synthetic observation tests the
alternate TypeScript marker. No shipping route or full-flow credit.
