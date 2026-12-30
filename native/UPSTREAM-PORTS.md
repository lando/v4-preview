# TypeScript upstream ports

The merge brings TypeScript main at `60e23e3d291560c759132309bcd944f490513622`
into Blood at `5503958d84a4dd0e51918c5b352dfe505235ff39`. The fork is
`c16b33879e8ca98fe96f3db559b0d62e00a046ca`. These 32 upstream changes are
reference behavior, and the column names which reach a user today. The later main at `3d5eeee8da178a94c7a7262958d070185e12e5f9` adds the six
Workspace rows at the end; the planned `apps:workspace:*` CLI is not wired.
The TypeScript merge gives them no native parity credit.

Native uninstall intentionally refuses two records the reference accepts: a
recorded executable path containing a `..` component, even if it resolves back
to the expected directory, and a world-writable install record. Neither is
trusted as proof of ownership. Both the executable and record stay in place.

Native system-trust setup records the public anchor's path and digest before
the first privileged write, including when it just created the root. The
version-1 reference receipt stays readable while applying; its transient
`completedStep` fact is removed when the receipt settles. This preserves
ownership evidence even when setup is killed before it can settle the receipt.

Native `uninstall --purge --undo` preserves the receipt and data root when a
selected host change has no matching path and digest, rather than reporting
manual cleanup and dropping the only evidence. It uses built-in commands for
system trust, cgroup delegation, and lingering instead of executing argv from
a persisted file. Other recorded owners remain manual; no commands from their
records are run.

The stored setup-to-purge comparison uses the managed runtime, the
checksum-verified native source cache, and an Alpine `3.20.3` image archive
under `LANDO_SETUP_MIRROR`. Both host privilege tools are fakes. The
comparison covers five normalized reference results, not every uninstall row.
It skips Traefik and the SSH agent on both sides.

Native deliberately does not include Bun. `meta:bun` and `meta:x` refuse
instead of starting another runtime. Run `bun` or `bun x` directly. The
reference runs both through the Bun runtime its own binary embeds, so
there is nothing to port, and the `meta:x` refusal says so.

Native `lando update` reads the channel manifest and its Sigstore bundle
like the reference, so a network failure is the same `UpdateNetworkError`
with the same retries. It then refuses by name before any change, because
nothing native verifies the bundle yet (#4388). The reference fails there
with `UpdateSignatureVerificationError` until a signed manifest exists.
`--rollback`, `--only=plugins` and `meta:install` do not need the channel
and work. The native-only `--check` flag is gone: `--dry-run` is the
preview, as in the reference.

Native `meta:install` and core replacement refuse when a parent directory
of the executable is owned by another account or writable by anyone but
its owner's private group. The reference has no such check. It also
refuses inside a user namespace that maps no root, where `/` shows as the
overflow account.

The install record holds the same data in the same layout. The reference
writes a build it read back with its keys in schema order (`sha256`, `size`,
`version`) and a build it just measured as `version`, `size`, `sha256`;
native always writes the second order. Both read either.

| Upstream | User-visible today | Behavior or maintenance | Native owner and acceptance |
|---|---|---|---|
| #4390 | no - CI and nightly install reporting | Nightly install coverage and failure reporting | Platform and acceptance. Port coverage/reporting when native distribution qualifies. |
| #4415 | yes - aggregate missing build-secret errors | Report all missing build secrets | Config and App. Aggregate names safely before activation and test that values stay out of errors. |
| #4393 | yes - install, update and rollback behavior | Shared install, update and rollback path | Platform. Verify convergence, interrupted writes and rollback with synthetic installs. |
| #4395 | no - engine uninstall planning split | Separate uninstall plan from execution | Platform. Test read-only planning and execution against a disposable install. |
| #4398 | yes - uninstall refusal while in use | Refuse uninstall while in use | Platform and SDK. Check live lease and stale lease behavior before removal. |
| #4399 | yes - typed uninstall failures reach the CLI | Typed uninstall errors | SDK. Map stable errors to CLI diagnostics and test both. |
| #4447 | yes - Windows replace/remove retry behavior | Retry Windows replacement/removal during antivirus holds | Platform. Verify bounded retries on a Windows runner. |
| #4444 | no - Mutagen daemon test fixture | Keep Mutagen test daemon alive on Ubuntu 26.04 | Platform and acceptance. Reuse the runner controls for native sync qualification. |
| #4430 | yes - safe host Git invocation and file scoping | Prevent project Git config from launching host programs | Platform and App. Prove safe Git invocation with inert hostile-config fixtures. |
| #4418 | yes - --trust-project placement and saved consent | Accept post-command trust flag and scope saved consent | CLI and SDK. Cover placement, durable scope and refusal before execution. |
| #4419 | yes - host-access consent and Podman seccomp profiles | Prompt for increased host access and support Podman seccomp profiles | Provider, CLI and UI. Verify consent transitions and provider-specific profile mapping. |
| #4421 | yes - bounded named-pipe env-file reads | Read a named-pipe env file once with a one-minute bound | Platform and Config. Test timeouts, single read, and bounded input consumption. |
| #4422 | yes - consent reduction and change reporting | Skip consent on access reduction and report changes since approval | SDK and UI. Test reductions, increases and typed diffs of approvals. |
| #4423 | yes - invalid build-folder diagnostics | Report invalid build folders before activation | App and Config. Check ordering and refusal before provider effects. |
| #4424 | yes - full-fork external input resolution | Resolve full-fork external inputs from the app's read locations | App and Platform. Cover relative inputs and containment with synthetic forks. |
| #4427 | yes - per-name environment consent | Consent scoped to named environment inputs | Config, SDK and UI. Check per-name approval, scope growth and redacted diagnostics. |
| #4428 | yes - per-name secret consent | Consent scoped to named secrets | Config, SDK and UI. Check independent secret approval and denied reads using canaries. |
| #4409 | no - engine Workspace staging internals | Track live Workspace use and recover abandoned staging | Platform and App. Verify locks and journal replay with interruption fixtures. |
| #4456 | yes - guarded volume removal and image identity | Engine-bound image identity, publication and volume removal guards | Provider. Test identity changes, cross-engine refusals and guarded volume deletion. |
| #4457 | yes - app:checkpoint:* commands | Coordinated multi-store checkpoints | App and Provider. Verify consistent capture, restore and partial failure recovery. |
| #4459 | yes - app:worktree:* commands and runtime.worktrees | Isolated seeded Git worktree apps | App and Platform. Wired app:worktree:* is separate from internal Workspace APIs. Verify provider-free create without start, list the uninitialized app, and preserve the source. |
| #4460 | yes - destroy --dry-run previews | Read-only previews for app and worktree destruction | App, CLI and UI. Wired --dry-run. Compare plan and refusal outputs with filesystem snapshots. |
| #4461 | yes - apps:gc and missing-root cleanup recovery | Journaled missing-root cleanup with backup holds | App, Provider and Platform. Test crash recovery and hold enforcement before cleanup. |
| #4435 | no - internal Workspace Git library | Create standalone Workspace repositories | Platform and App. Internal Git library operation. Test independent history and safe initialization at the library boundary. |
| #4436 | no - internal Workspace Git library | Move Workspace commits between repositories | Platform and App. Internal Git library operation. Verify bounded transfer and refusal with synthetic repositories. |
| #4469 | no - internal Workspace Git library (commands unwired) | Inspect a Workspace and export a patch | Platform and App. Internal Git library operations. Test status and patch output at the library boundary. Planned workspace:status/export commands are unwired and have no CLI parity case. |
| #4412 | no - SDK Workspace receipts and failure contracts | Workspace recovery receipts and owner failure contracts | SDK and App. Verify receipt placement, denial codes, replay eligibility and owner failure preservation with synthetic Workspace failures; no CLI surface yet. |
| #4416 | no - internal state-store lock reads | Lock-free Workspace repository reads | Platform. Test existing shared sentinel reads without creating or waiting for a lock, empty sentinels, and Windows ACL classification. |
| #4433 | no - internal engine Workspace journaling | Journaled Workspace target operations and recovery | App and Platform. Recover interrupted target requests, removed tombstones and removal stop failures across Workspace fixtures. |
| #4450 | no - internal engine Workspace client state | Frozen Workspace request tracking and lost-reply recovery | Platform and SDK. Restart the Workspace client mid-request, recover the reply, reject contradictory removal receipts and verify persisted-state round trips. |
| #4451 | no - Workspace recovery tests and contributor docs | Cross-ledger Workspace recovery proofs and adapter obligations | Acceptance and Platform. Run the dual-ledger recovery suites and repository adapter contract checks against synthetic stores. |
| #4453 | no - engine and SDK Workspace internals | Per-Workspace engine repositories and one removal path | Platform. Verify independent Workspace repositories, repository adoption, deletion and refusal paths at the engine boundary. |
| #4477 | yes - `app:worktree:create` and `app:worktree:destroy` no longer run Git programs or filters the project's own Git configuration names | Create and remove linked worktrees without the project's Git configuration | App and Platform. Native refuses both commands today. Port `git/src/worktree-create.ts`, `worktree-remove.ts` and `owned-directory.ts` together with #4459, never the older host-Git path. |
| #4482 | yes - a workspace app has no host `lando` in its containers, and `lando info` says why | Plan no host-proxy for workspace apps | Planner and App. Ported in `planner/worktree_isolation.blood` and `ops/info.blood`. The stored `workspace` case in `acceptance/oracle/cases` holds the reference plan. |
| #4274 | yes - `extensions: [brotli]` on PHP services | Add brotli to the PHP extension catalog | Planner. Ported by `planner/generate_plan_data.mjs --write`, which reads the reference catalog. |
| #4493 | yes, on Windows - a program named without a path is looked up on `PATH`, never in the project folder | Look up host programs on PATH only on Windows | Platform. Not ported. Every native host-program lookup on Windows must skip the working directory; prove it with a planted `git.exe` in the project. |
| #4494 | no - hidden `apps:workspace:create` | Create a local workspace and start its app | App and Platform. Not ported. Lands with the other `apps:workspace:*` commands, including the refusal of `--trust-project` with `--request`. |
| #4479 | no - internal workspace records | Record when Workspaces apply no resource ceiling | App. Not ported. Belongs to the workspace engine, which has no native part yet. |
| #4480 | no - internal workspace budget | Use all detected CPUs for the default Workspace budget | App. Not ported. Lands with the `apps:workspace:*` commands. |
| #4481 | no - internal workspace start | Let a new workspace start finish a partial workspace | App. Not ported. Lands with the `apps:workspace:*` commands. |
| #4483 | no - internal workspace repositories | Build workspace repositories privately and prepare them before publishing | App. Not ported. Lands with the `apps:workspace:*` commands. |
| #4484 | yes - tooling, aliases and plugin commands cannot take `workspace` or a `workspace:*` name, and the refusals say "is reserved for ..." | Reserve workspace command names | Planner, CLI and SDK. Not ported. Native accepts `tooling.workspace` today, in `app:config:lint` and when it plans. |
| #4487 | no - hidden `apps:workspace:list` and `apps:workspace:status` | Add live workspace list and status reads | App and CLI. Not ported. Lands with the other `apps:workspace:*` commands. |
| #4488 | no - internal workspace engine | Add workspace local engine adapters and source checks | App. Not ported. Lands with the `apps:workspace:*` commands. |
| #4489 | no - tests only | Make two MCP tests wait for the command to start | Nothing to port. |
| #4495 | yes, in one place - an `events:` step cannot run `apps:workspace:start` or `apps:workspace:stop` | Add hidden local workspace start and stop | Planner for the event refusal; App for the hidden commands. Not ported. |

## Reference qualification

### Intentional difference: a rejected database dump does not change live data

Native imports load the dump into an isolated copy. If the database client
rejects the dump, native discards that copy and resumes the original volume.
The reference can leave statements executed before the error in the live
database. Native reports the rejected SQL and the recovery point without
directing the user to restore data that did not change.

The physical copy requires a quiet source. Copying files while the server
can write them would not yield a consistent database or preserve writes made
after the copy.

### Intentional difference: a build secret is not a context file

TypeScript packs an included file as ordinary context data
(`container-runtime/src/build-context.ts:147–161`), then appends the secret
separately (`container-runtime/src/image-build.ts:360–369`). Podman removes
only the randomly named upload before the build runs
(`container-runtime/src/image-build-secrets.ts:27–41`). `COPY .` can therefore
copy the original file into an image layer. Native refuses before hashing or
uploading a context that includes the source or a physical alias. Exclude
the file and its aliases in `.dockerignore`, or move the source outside the
context; native does not silently change what `COPY` sees.

Five-line reproduction on a disposable reference engine, in an empty app directory:

```sh
printf '%s\n' 'name: context-secret-check' 'services: {web: {type: lando, command: "sleep 100000", build: {context: ./context, dockerfile: Dockerfile, secrets: [fixture]}}}' 'secrets: {fixture: {file: ./context/fixture-secret.txt}}' > .lando.yml
mkdir context; printf '%s\n' synthetic-context-check > context/fixture-secret.txt
printf '%s\n' 'FROM alpine:3.20' 'COPY . /copied/' 'RUN --mount=type=secret,id=fixture test -r /run/secrets/fixture' > context/Dockerfile
lando start --format=json
lando exec web -- test -f /copied/fixture-secret.txt
```

The final command exits zero on the reference. With `fixture-secret.txt` in
`context/.dockerignore`, the required mount still works and the copy is absent.

### Intentional difference: an expression in a `sysctls` list entry

TypeScript plans the text of the expression, not its value, for a list entry
such as `sysctls: ["net.core.somaxconn={{ app.name }}"]`: the kernel setting
becomes `{{ app.name }}`. Compose list entries turn into a map before the
expressions are read, and nothing carries the expression's position over to the
new key, as is done for `environment`. The map form
`sysctls: {net.core.somaxconn: "{{ app.name }}"}` plans the value in both.
Native refuses the list form by name. The TypeScript fix is to move the
position when the list turns into a map.

### Reference baseline

Keep `48d4e918701ed311fcef13826167c09619fdc4f2` and its existing native
acceptance inputs immutable as the historical lane. Stage the exact new main
commit in a separate checkout using the committed Bun version and frozen
`bun.lock`. Build and qualify the actual TypeScript CLI with fresh synthetic
roots. Record source, lockfile, toolchain and binary identities. Compare
upstream's own affected tests and safe entry-point probes before treating new
captures as expectations. Keep a separate denominator for new behavior and
record expected historical differences, unavailable runners and refusals.

Port shared invocation consent and safe host Git observation before dependent
Workspace reads and lifecycle mutations. Qualify read-only inspection and
destroy previews before wiring any state change. Gate checkpoint, recovery and
cleanup changes on engine identity, live-use tracking and journal failure tests.

## Preserve legacy agent skill files

For `init --agent-skills`, Native treats a changed skill with an ownership
marker but no digest like a digest mismatch: it preserves the file, reports
the `conflict` action, and exits 0. TypeScript's
[`decideFileMode`](../managed-file/src/decisions.ts#L120) treats a missing
digest as proof of ownership and replaces the file without a backup.

```sh
cd "$(mktemp -d)" && mkdir -p .agents/skills/lando
printf '%s\n' '# lando-generated:lando:agent-skills:skill owner=lando%3Aagent-skills' 'My local notes' > .agents/skills/lando/SKILL.md
lando init --agent-skills --yes --format=json && cat .agents/skills/lando/SKILL.md
```

### Intentional CLI differences

Native server database imports load and verify a copy of the data, then swap it
in with the reference volume swap protocol. The copy is a folder of the
database's own volume, and the publication record names it before it exists.
Either CLI can discard an unfinished copy or finish an interrupted swap. The pre-import
recovery point uses the shared snapshot catalog; an interrupted snapshot is
not usable until its sidecar commits. An interrupted TypeScript logical
import can leave partial writes on the live volume. Restore its recovery point
with `lando db:restore <snapshot-id> --service <service>` before retrying.

MongoDB without a readable offline version starts directly, as in TypeScript.
An FCV refusal can write a WiredTiger shutdown checkpoint. The recovery proof
is that the original image opens the retained volume and returns the same
documents, not that the raw volume hash stays unchanged.

Native masks `x-data.pin` and `x-data.pwd` in `app:config` **resolved**, **raw**
and **merged** views. The current TypeScript CLI prints their values. Names
such as `pinned` and `pwdless` are not masked.

Native starts global services one selection at a time and keeps the applied
record's entries of every service it did not select. The TypeScript CLI drops
the entries of siblings that are stopped or gone, which loses the record of
what they ran as.

When no router port is free, native reports the ports it tried and why each one
failed, but does not name the program that holds them.

A global `.lando.yml` with `events` is refused by name when a command starts
global services, because native does not run global events.

Native creates new authored Landofiles at `0600` because local overlays can
contain secrets. The reference uses `0644` under umask `022`. Both preserve the
mode of an existing file.

Native checks the bytes and private mode of a pending removal's backup again
before unlinking the source. TypeScript recovery calls
[`publishBatchEntry`](../managed-file/src/batch-recovery.ts#L194), whose
[remove branch](../managed-file/src/batch-entry.ts#L269) checks the source
but not the backup. The v3 journal and lock are shared; the check differs.

To reproduce on a disposable Lando 3 app with a `.lando.recipe.yml` layer:

1. Run `lando app:config:translate --from lando3 --write` under a debugger and
   kill it just before `unlink(".lando.recipe.yml")`.
2. Overwrite `.lando.recipe.yml.bak.<digest>` and change its mode to `0644`.
3. Run `lando app:config`. TypeScript succeeds and removes the source despite
   the damaged backup. Native must leave the source and journal in place and
   name both paths in the error.

Native `doctor` does not echo a malformed `DOCKER_HOST` endpoint: a value
that cannot be parsed can contain credentials that cannot be separated
from the rest of the endpoint.

Native purge refuses a missing socket named explicitly by `DOCKER_HOST`.
The reference marks the engine skipped. Native keeps the installation
because it cannot inspect the configured engine for resources it owns.

If setup dies after publishing the managed nft wrapper but before its version
marker, Native reinstalls from the verified Debian packages and writes the
marker. The reference accepts that working wrapper without a marker. Both
can still use nft shipped as part of a runtime bundle without a marker.

## First-run Linux comparison

Two empty homes used separate managed engines, no privileged changes,
and identical setup flags: `--provider=lando --skip-install-ca --skip-proxy
--skip-shell-integration --no-interactive --yes`. After `lando init --recipe
empty --name first --yes`, the generated Landofiles were byte-identical.
Both runs added the same unrouted Compose service using
`docker.io/library/alpine:3.20.3` before `lando start`.

The byte counts are downstream TLS tunnel bytes observed by a dedicated
loopback proxy, not decompressed artifact sizes. Times are wall clock for a
single cold run, not a throughput benchmark.

| Command | TypeScript status / seconds / bytes | Native status / seconds / bytes |
| --- | --- | --- |
| `setup` | 0 / 18.349 / 54,036,471 | 0 / 71.510 / 54,080,698 |
| `init` | 0 / 0.661 / 0 | 0 / 0.553 / 0 |
| `start` | 0 / 5.412 / 3,673,637 | 0 / 4.503 / 3,673,637 |
| `poweroff` | 0 / 19.621 / 0 | 2 / 0.006 / 0 |

Ignoring only home and install paths and elapsed durations, `init` matched
line for line, as did the final `start` result. Native omits the successful
setup task tree and trust summaries and prints one image-pull notice instead
of the reference's build, apply, and readiness task lines. On a bundle
download failure, Native reports the actual retries and the terminal task
result together after the last attempt.

At the time of this first-run capture, native refused `apps:poweroff`. The reference
powered off the native app and its disposable engine after recording that
refusal. Both managed sockets were gone at the end. This comparison does not
exercise global Traefik or the managed SSH service.

### Remaining `apps:poweroff` differences

- `landofileEvents` is `skipped` with a reason, because poweroff never reads a
  Landofile. A project's own stop hooks do not run. The reference runs them and
  warns `LANDO_EVENTS_SKIPPED` when a Landofile is broken.
- Text output has no task tree for deleted scratch apps and no boxed summary.
- An app recorded on another engine is a failure instead of `skipped`.
- A global app on a provider other than `lando` is refused.
