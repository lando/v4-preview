# Upstream TypeScript behavior oracle

This lane covers 18 Linux x64 compiled CLI cases at upstream `60e23e3d291560c759132309bcd944f490513622`. The historical acceptance lane stays pinned to `48d4e918` and retains its own 392/424 functional result. The 18 cases here qualify the TypeScript reference only.

## Build and check

Use a clean disposable checkout of the revision and tree in [reference.json](reference.json), ordinary user privileges, Python 3.11 or newer, and Bun 1.5.0 on Linux x64. Check the compiler version and revision with `bun --revision` and compare the Bun and lockfile SHA-256 values with the manifest. Use the pinned checkout's documented container-helper fixture to build a CLI for host-only checks.

```sh
bun install --frozen-lockfile
bun run codegen
export LANDO_CONTAINER_HELPER_DIR="$(bun -e 'import { stubContainerHelperDir } from "./core/test/build/fixtures/container-helper-stubs.ts"; console.log(await stubContainerHelperDir())')"
export XDG_CACHE_HOME="$(mktemp -d)"
bun run scripts/build-compiled-binary.ts --target bun-linux-x64 \
  --outfile ./core/dist/lando --minify --sourcemap=external
```

Run `python3 -B check.py <upstream-checkout> <upstream-checkout>/core/dist/lando` from this directory. The checker verifies the Git revision and tree, clean status, lockfile, Bun pin, and the build's two-line source receipt. A rebuilt binary must match its own receipt and the pinned source digest. The manifest separately records the SHA-256 and byte count of the original capture executable. These values describe a compile-only executable with stub helpers. They exclude managed runtime and packaging.

The recipes and expected streams are in [cases.json](cases.json) and [expected.json](expected.json). Each run uses a private fixture with isolated Lando roots and explicitly unavailable Docker and Podman endpoints. The only stream substitution replaces the exact fixture root with `<FIXTURE_ROOT>`. Exit codes and both resulting streams must match. Existing entries retain their captured file modes and content hashes. New entries may appear only in the recorded top-level roots. This does not establish the contents of generated cache or lock files. The synthetic env and secret values must stay out of both streams. The destroy preview also requires unknown runtime state for every provider.

## Contract receipts

The upstream source and fake-provider run passed 334 tests and 1,124 assertions across the 13 files below. Those counts are independent of the compiled cases. Paths are relative to the pinned upstream checkout.

| Contract | Compiled observations in this lane | Source or fake-provider receipt |
|---|---|---|
| Invocation and host approval | Unknown command exits 2. Outside bind mount exits 1 with a streamed `HostApprovalRequiredError` identifying the bind and its location. `app:trust list` exits 0 with empty roots. The unsupported `--list` spelling exits 2. | `core/test/cli/invocation-session.test.ts`, `engine/test/tooling/invocation-authority.test.ts`, `engine/test/project-approval/trust-agreement.test.ts` |
| Named environment and secret admission | Missing env exits 1 with `ConfigExpressionError`. Set env exits 1 with an environment approval item. An env-store secret reference exits 1 with a secret-reference item whether its value is present or absent. The invalid singular expression scope produces `LandofileValidationError`. | `engine/test/project-approval/trust-agreement.test.ts`, `engine/test/tooling/invocation-authority.test.ts` |
| Discovery and engine identity | Authored summary returns the fixture app, service and layer. `app:info` exits 1 with `ProviderUnavailableError` for the private socket. | `engine/test/operations/app-handle-engine-identity.test.ts` |
| Checkpoints | Empty `app:checkpoint:list` exits 0 with an empty checkpoints array. | `core/test/cli/app-checkpoint-output.test.ts`, `engine/test/operations/checkpoint-consent.test.ts` |
| Worktree and Workspace isolation | Worktree creation help returns static text. Listing outside a repository gives `AppWorktreeError` with `not-a-repository`. | `engine/test/services/app-planner-worktree-isolation.test.ts`, `git/test/workspace-repository.test.ts` |
| Destroy preview | `app:destroy --dry-run` returns planned actions and deferred ownership/in-use/file-sync/hook checks. It retains checkpoints and snapshots and writes no fixture files. | `engine/test/project-approval/event-previews.test.ts`, `engine/test/operations/destroy-checkpoints.test.ts`, `engine/test/operations/destroy-quiescence-receipt.test.ts` |
| Cleanup journal and backup holds | `apps:gc --help` describes the entry point. | `core/test/cli/apps-gc-recovery.test.ts`, `engine/test/operations/apps-gc-backups.test.ts` |

Next, seed exact synthetic receipts for approval/revoke, selected versus applied engine, checkpoint recovery, two-worktree isolation, and a paused cleanup journal with backup holds. Check raw streams, exit codes, state diffs and ordered fake-provider calls before adding separately authorized real lifecycle tests. SDK embedding, actual helper execution, live engines, managed runtime setup, backups and recovery against real stores, release packaging and platforms beyond Linux x64 remain outside the compiled cases.

## Provider-free worktree scenario

Run `python3 -B worktree.py <upstream-checkout> <upstream-checkout>/core/dist/lando` from this directory. This is one additional scenario with four CLI invocations, separate from the 18 compiled checks above. It covers the flow in the upstream Git worktrees guide added by #4459.

The fixture creates one local Git repository with a fixed commit and a dirty source checkout. It invokes `app:worktree:create feature` without `--start`, lists from each checkout, and repeats create to capture the `adoption-required` refusal. The generated sibling shares the source Git common directory and has its own branch and managed local override. Both listings show `uninitialized` with empty routes and connections. The source branch, commit, index entries, configuration and working files are checked before and after. Creation adds the intended shared Git worktree registration and branch. Listing and refusal preserve both registrations and the worktree contents. The only observed Lando data entries are local lock bookkeeping.

[The capture](worktree-expected.json) preserves the two streams and exit code for each invocation, the override bytes, Git observations and the generated Lando state paths. The fixture root is the only substituted value. Git is configured without remotes or transport protocols, and the Docker and Podman endpoints are private nonexistent sockets. The fixture does not cover adoption itself, provider startup, running app preservation, or seed and recovery flows.

At this upstream pin, #4435, #4436 and #4469 exercise internal Git Workspace library operations. They are separate from the compiled `app:worktree:*` surface tested here.
