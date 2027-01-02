# Lando v4: Scratch Apps

> **Part 19 of 22** · [Index](./README.md)
> **Read next:** [20 Programmable Execution](./20-programmable-execution.md)

**Scratch apps** are short-lived Lando apps whose resources and materialized state are owned by an Effect `Scope`. They support isolated forks of existing apps, recipe-backed temporary stacks, and library-hosted test environments.

---

## 21. Scratch Apps

### 21.1 What scratch apps are

A scratch app:

- Has an identity disjoint from user and global apps (§21.2).
- Has a Lando-managed root at `<userDataRoot>/scratch/<id>/`, populated from a source app, recipe, or explicit programmatic configuration and workspace.
- Uses the standard Landofile, planner, build, provider, router, and certificate contracts.
- Is owned by a `Scope` whose finalizer destroys containers, applicable volumes, routes, host-proxy state, transcripts, caches, and the materialized root.
- Is excluded from cwd discovery and is addressable only through `apps:scratch:*` or the library API.

A scratch app is not a Git worktree, a source-app extension, a persistent project, or a multi-instance fleet. Fork mode is a point-in-time copy; `apps:init` remains the path for permanent projects.

### 21.2 Identity

`AppRef.kind` discriminates `user`, `global`, and `scratch`. Cache keys, provider labels, environment, events, and persistent artifacts MUST use `(kind, id)` rather than id alone. Physical names carry no kind: container, app network, and DNS names derive from the slug, and app volume names derive from the recorded data name (§7.4). The scratch id shape `scratch-<base>-<6 hex>` is therefore reserved: a user app whose slug matches it MUST fail with `AppIdReservedError` (§7.4) before planning. `isLandoScratchSlug` in `@lando/sdk/schema` is the only definition of that shape. A folder first started under such a name and later renamed keeps its recorded data name, so its volumes keep their old names and its data survives; volume ownership checks still apply.

| Field | Contract |
|---|---|
| `kind` | `scratch` |
| `id` | A validated, unique `scratch-<base>-<suffix>` identity derived from source or `--name`. New ids are at most 40 characters, with a base of at most 25 and a six-digit hexadecimal suffix. Existing longer ids remain valid. |
| Root | `<userDataRoot>/scratch/<id>/` with the materialized app under its managed root, which is exactly `0755` when Lando creates it, because container users bind it; a `full` copy ends with its source root's mode instead and is `0700` until the copy finishes. Its parents follow the umask. |
| Provider labels | `dev.lando.scratch=TRUE` and `dev.lando.scratch-id=<id>` on every provisioned container, volume, and network, in addition to §6.5 labels. New scratch service containers also carry `dev.lando.provider=<plan.provider>`. Lando sets it even if the project supplies a different value. |
| Environment | `LANDO_PROJECT=<id>`, `LANDO_APP_NAME=<id>`, `LANDO_APP_KIND=scratch`; `LANDO_APP_KIND` applies to every app kind (§6.9). |
| DNS | `<service>.<id>.internal` |

Scratch ids MAY appear in user-facing output and are not secrets.

### 21.3 The scratch app root

Scratch state lives under `<userDataRoot>/scratch/<id>/`, including the materialized root and the `scratch-app-plan` record, from which `scratch:info` derives its output; artifact-step outcomes use the scratch id's own records in the data-root `artifact-build-results` index and reuse any other owner's record of the same build key (§6.13.5), so a fork reuses its source app's built images; app-step outcomes use the scratch id's own bucket in the `build-results-owned` index (§12.1), so two scratch apps never share app-step results even when forked from one source app. Build transcripts live under the scratch branch of the standard build artifact root (§12.4). On macOS, acquisition marks each scratch instance directory as excluded from Time Machine once, before anything is copied into it, with the same sticky extended attribute `tmutil addexclusion` sets. The mark needs no subprocess or admin rights and follows the directory when it is renamed. A mark that cannot be set MUST NOT fail acquisition.

The entire scratch tree MUST be excluded from cwd discovery. After resource destruction succeeds, scope finalization removes the scratch app's app-step results, root, caches, and transcripts; its artifact records are released (§6.13.5), so a scratch app of the same stack started within the release window reuses its built images. App-step results are bound to their container (§6.13.5), so removing them is storage cleanup. A crash may leave them behind; `apps:scratch:gc` reaps them (§21.11).

### 21.4 Scratch sources

`ScratchSource.kind` is `fork`, `recipe`, or `config`:

- `fork` identifies the resolved source app root, source app id, and copied Landofile layers.
- `recipe` identifies a standard `RecipeRef` and resolved answers (§8.8.4).
- `config` carries `config: Schema.Encoded<typeof LandofileAuthoringShapeWire>` and authoritative `sourceRoot: AbsolutePath` (§21.4.3). Acquisition payloads are separate from registry/listing source summaries.

#### 21.4.1 Fork mode

`apps:scratch:start --fork [--source <path>]` copies the resolved source app root; without `--source`, standard cwd discovery applies (§7.1).

An explicit source, `source: { kind: "fork", path }` in the library, MUST be an existing directory. Relative paths resolve against the invocation cwd (the retained runtime's `cwd` for library calls). Standard discovery starts at that directory and may find the Landofile in a parent. An absent app at an explicit source fails with `ScratchAppError` and operation `acquire`. The path is acquisition input only; it does not change the cwd used for mounts (§21.7) or appear in scratch source summaries.

A top-level native `apps:scratch:start --fork --source <path>` MUST validate the parsed source and isolation flags, then resolve the existing directory and discover the canonical app root with the runtime's configured discovery exclusions, before importing app-local plugins. That root supplies the app-local portion of the command's only plugin graph, under ordinary plugin trust and precedence (§9.3, §9.7). The invocation cwd, including the cwd used for mounts, does not change. A refused target MUST NOT select app-local plugins from the source, caller, or a fallback root. Acquisition MUST use the admitted root without a new upward search, and refuse observed directory or root replacement rather than acquire a different app.

For a full copy, pin the selected source root even when `--source` is omitted. Recheck it after `pre-data-transfer` subscribers finish, before opening the source tree, before reporting transfer success, and after the transfer before planning or activation. Observed replacement fails acquisition and follows normal scratch cleanup. These checks do not make filesystem operations atomic.

Retained runtimes and calls dispatched through SDK, event, nested command, or MCP surfaces do not retarget for a scratch source. When app-local plugin discovery is enabled, Lando MUST verify that an explicit source would select the same effective plugins under the acquiring runtime's policy (§16.10). Compare manifests without importing source plugins. A mismatch fails with `ScratchAppError` and operation `acquire` before source Landofile evaluation, planning, provider actions, copying, or scratch registration.

- Materialization is a content copy, not a hardlink or CoW overlay (§21.15).
- Full-fork exclusion patterns use `.gitignore` anchoring: a pattern without a slash matches an entry name at any depth, one with a leading or inner slash matches from the app root, and a trailing `/` matches only directories. Generated and dependency-heavy paths are excluded by default.
  - Lando owns the wildcard grammar; it MUST NOT change with the bundled runtime's glob support. `*` matches any run of characters within one path segment, `**` any number of segments including none, `?` one character other than `/`, `[...]` one character from a set or range (a leading `!` or `^` negates it, and a `]` right after the opening bracket or negation is a member), and `{a,b}` any one comma-separated alternative, nestable. Every other character matches itself: `(`, `)`, `|`, `@`, `+`, a non-leading `!`, backslash (there is no escape character), commas outside a group, an unclosed `[` or `{`, and a brace pair without a top-level comma, so `{1..3}` is not a range.
  - The rule order is built-in defaults, fork-ignore rules, then caller patterns (`--exclude` or library `excludes`). Rules cannot negate earlier rules or restore paths. Each explicit rule retains its file and one-based physical line or caller argument index. Rules MUST NOT enter the registry, a plan, or a source summary.
  - Lando MUST read exclusion rules from no file other than `.lando/fork-ignore` at the pinned source root, whether discovery or `--source` selected it. The file is not a Landofile layer, and no Landofile key configures exclusions. It applies to TypeScript-only apps and is independent of `--name` and `--no-local-overrides`.
  - `.lando` MUST be a real directory and `fork-ignore` a regular file; a symlink or any other entry type at either name is invalid. A missing `.lando` directory or a missing file means no file rules.
  - The file is strict UTF-8 with an optional byte-order mark and LF or CRLF line endings. It holds at most 64 KiB, 256 physical lines, 512 bytes per line without its terminator, and 128 rules. A line whose first byte is `#` is a comment. A line that is empty or holds only whitespace is blank. Every other line is one rule, taken verbatim: nothing is trimmed, unescaped, or split, and a `#` after the first byte is part of the pattern.
  - One SDK pattern schema validates every rule from both origins. The fork-ignore file and the caller list (`ScratchAcquireInput.excludes`) each hold at most 128 rules, and every rule is at most 512 UTF-8 bytes. The schema rejects blank patterns, leading `!`, control characters, and empty match keys after normalization.
  - The CLI and service share caller-pattern validation before any I/O, including answers-file reads, source resolution, and explicit-source plugin admission. Caller patterns require a full fork; in other fork modes or with a `recipe` or `config` source they fail with `ScratchAppError` at `acquire`. Invalid patterns, including an explicitly empty `--exclude` value, fail with the same error and name the argument. An absent or empty library list adds no rules.
  - A full fork reads the source file as bytes after pinning the source root and before registration, copying, or provider work. This read MUST NOT load a Landofile layer, evaluate TypeScript, render a template, or acquire an include. An invalid entry type, unreadable file, format violation, or invalid rule fails without fallback as `ScratchAppError` at `acquire`, naming the file and any offending line. In-place forks and non-fork sources never read it.
  - At each subsequent pinned-root recheck, read the source file again: after `pre-data-transfer` subscribers and before opening the tree, before reporting transfer success or publishing `post-data-transfer`, and after transfer before compiling the copy. The bytes MUST match the initial read; appearance or disappearance counts as a change. A difference fails before provider work as `ScratchAppError` at `materialize`, with retry remediation, and the copy MUST be removed even with `--keep-on-failure`.
  - The file is copied like other app content and MAY exclude itself. Lando never reads the copy as policy.
  - Use the verified transfer's `sizeBytes` (copied regular-file content), without walking either tree again. After the post-transfer checks pass, a size of at least 1 GiB publishes one `message.warn` with code `LANDO_SCRATCH_FORK_LARGE_COPY`, declared in the §8.11.1 warning-code table, and remediation naming `.lando/fork-ignore` and `--exclude`. The warning does not fail the fork. Failed transfers and transfers with no reported size do not warn.
- A full copy has one content contract on every host; there is no platform-specific copy path whose result may differ.
  - Exclusion is decided before descent. An entry whose name alone excludes it MUST NOT be opened, read, or resolved, so an unreadable excluded directory or link never fails the copy.
  - A symlink that survives the name check is resolved only to classify it and to match its app-relative physical target, when it has one. A link whose physical target is excluded is skipped, so a link is never a way around an exclusion. An accepted link is recreated with its link text and is not followed; a broken link keeps its text.
  - Copied regular files and directories keep their mode and modification time, including mode bits the process umask would clear.
  - Source files that are hard links to one another stay linked to one another in the copy and are never linked to the source. A copy that cannot preserve that identity fails with a located error.
  - Sockets, FIFOs, and device nodes are omitted.
  - A fresh name is created exclusively: two source names that the destination filesystem resolves to one entry fail with a located error and never overwrite each other.
  - Interruption settles before cleanup: work already started is joined, no new entry is started, and nothing is written after the copy reports its outcome.
- All selected Landofile layers and an existing lockfile survive copy exclusions from every origin. Merge and include resolution run at the exact copied root without upward discovery or fallback to the source. If copy exclusions remove a required Landofile input, acquisition fails before provider actions.
- For a full fork, Lando MUST interpret a relative secret `file`, service or `serviceDefaults.env_file` entry, file-backed `security_opt` seccomp profile, or Compose `build` context according to where the path leads in the source app, after following links. If it leads outside, the fork uses that physical path, not a path chosen by the copy or its parent. If it leads inside, the fork uses the corresponding file or directory in the managed copy, not source data. Absolute and home-relative paths do not relocate. The ordinary host-exposure checks still apply to those paths, and failures about an outside input identify the source path. Relative bind mounts still follow §21.7.
- A full fork evaluates the Landofile in the copy. When a selected layer is TypeScript, the copy also carries that layer's author-module dependencies (§7.1.1). YAML-only forks and in-place fork modes run no discovery and copy no packages.
  - Discovery runs once per fork in a fresh resolver process with a private working directory, home, and configuration and a replaced environment. It reads current source manifests and links without evaluating app code, running preloads or package scripts, installing, or downloading. It follows only literal runtime edges: static import and re-export, literal `import()`, and literal `require`. Host-owned modules (§7.1.1) and built-ins are terminals; `import type` is ignored.
  - A reached dependency is an app file, an app-relative link, or an installed package admitted through a named package entry below the app or below an already admitted package. A reached package is copied as a directory with its manifest, built files, and data, never with its nested `node_modules`; separately reached nested versions keep their own lookup slots. Each package has one physical copy. The first alias in discovery order holds the real directory and every other alias is a relative link inside the copy, or a managed junction where the host cannot create one. The copy MUST NOT contain a link, hard link, or path that leads back to a source package.
  - Before evaluation, every discovered literal edge MUST resolve in the copy to its expected managed target, for both import and require conditions. The guarantee covers those verified edges and the managed links; it is not a confinement boundary for arbitrary file access by author code.
  - Acquisition MUST refuse, naming the importer and specifier: an unresolved literal edge, including one the author treats as optional; a reached native addon; a package reachable only through a parent directory outside the app; Yarn Plug'n'Play; custom resolution conditions; TypeScript path remapping; and any placement the copy cannot reproduce. A refusal MUST NOT widen into a broader copy.
  - A computed load is not discovered. It may load files inside an already copied package. A computed load of another package fails during copied evaluation with the loader's tagged error, and remediation suggests a literal import. Lando does not promise to detect a computed load that happens to resolve.
  - Explicit rules, from the fork-ignore file and the caller, are matched separately from the defaults and keep the rule that matched. A rule that removes a required alias, physical target, package content, or app-local input fails acquisition with the rule, its origin, and the importer, whether discovery or the copy layout finds it; no other alias restores it. Default exclusions still gate descent: only the exact admitted files and package roots, with their minimal parents, are added. Resolving a literal edge MAY read the package metadata needed to identify it before the final path is known; the copier still MUST NOT descend an excluded tree on speculation.
  - Dependency preparation runs inside the guarded transfer, after `pre-data-transfer` subscribers and endpoint admission. Observed file, manifest, directory, and alias identities are rechecked before reads, before transfer success is reported, and after the transfer. A change fails acquisition with retry remediation.
  - Discovery is bounded: 64 packages, 256 aliases, 2,048 scanned scripts, 4,096 literal edges, 8 MiB per scanned script and 32 MiB in total, 64 traversal levels, 1 MiB per protocol message, and a 5 second deadline. The projected copy is bounded separately from the app copy at 8,192 entries and 128 MiB of regular file bytes. A limit failure reports the path, the metric, and the ceiling.
  - These refusals are `ScratchAppError` with operation `materialize` and a structured cause that preserves the safe reason, importer, specifier, path, and rule. Resolver stderr, file contents, and environment values MUST NOT appear. Remediation MAY offer `--isolate=cwd`, and when it does it MUST state that writes then affect the source tree.
- The selected Landofile's authored identity and version constraint are checked before its resolved app name is rewritten to the scratch id. The id base defaults to the source's resolved name, which is its folder's name when no layer sets one (§7.4).
- `--no-local-overrides` omits local and user layers, in either form, before layer form checks and compilation for all fork modes. In `full` mode those files are also absent from the copy, and so is any symlink whose physical target is one of them. The first discovered app directory remains authoritative even if omission leaves it without an eligible layer.
- Source loading MUST NOT recover managed file edits or publish include pins to the source lockfile. A full fork without `--name` projects only the id base from the selected source layers, without acquiring includes. Ordinary resolution (§7.1.1) MAY reuse a dependency resolved earlier. If the projection fails, the id uses the source folder's name; acquisition still depends on the copied Landofile. `--name` skips projection. In-place fork modes compile at the source root once.
- Materialization is atomic. Failure raises `ScratchAppError` with operation `materialize` and, unless `--keep-on-failure` applies, attempts to remove the partial root without replacing that failure; provider actions MUST NOT begin first. An unsatisfied copied version constraint remains a top-level `LandofileVersionConstraintError` and always cleans up the unstarted copy.
- Fork materialization MUST NOT implicitly copy source persisted-home stores (§6.5).

An explicitly requested full managed fork MAY use the source project's approval (§7.9) to evaluate an exact reviewed TypeScript snapshot in the managed copy. Before evaluating, Lando MUST verify the original native directory identities of both the source root and the managed copy, the source approval for the exact reviewed digest, and equality of the covered bytes and resolved import graph in the verified copy projection. A missing or mismatched input MUST prevent evaluation. A static `import.meta.dir` in the reviewed module MUST identify that module’s verified directory in the managed copy. The decision applies only to this copied evaluation during the fork invocation. It MUST NOT write an approval for the copy or carry any other authority from the source, including scripts, tooling, events, or Git credentials. Host exposures follow the rule below.

A fork of an app in a workspace, in every isolation mode, keeps that workspace's limits and has no host-proxy ([Workspaces](./workspaces.md) §9.1). The source root decides, not the managed copy, and the saved scratch plan carries both for later commands.

A fork, in every isolation mode, uses the source project's approvals (§7.9) for the host exposures of its plan: bind mounts, mounted config files, secret files, env files, build contexts, container security settings, host agents, host readiness commands, the host environment variables that the project reads, and the secret references that it uses. An exposure is approved when the source holds an approval for the same scope and the same covered content: the setting and the physical host path it reaches, the name of the variable, or the reference. Any other exposure, such as one that only the copied Landofile, a flag, or an omitted override brings in, needs its own approval.

- Lando MUST pin the native directory identities of the source and, in `full` mode, the managed copy before copying. Every check verifies both identities and resolves every host path again. A path that a full fork took from the source layout (§21.4.1) is already the physical one, so its checks are about that place, and an item shows that path. The checks run after mounts are isolated, before apply, and for each later operation on the fork in the invocation. A replaced directory, a link that leads elsewhere, or a revoked approval MUST stop the operation.
- A path inside the source app needs no approval in a fork, because the app itself needs none for it.
- An interactive answer or `--trust-project` covers this fork only: it holds for the invocation, applies to requests about the source app or the fork's managed directory, and MUST NOT be saved for either. This holds for every approval of §7.9: host exposures, environment variables, secret references, TypeScript layers, Git credentials, project scripts, event steps, and tooling. `--trust-project` MUST NOT load, approve, or fail on a Landofile layer that the fork omits, except where Lando has to read the source app to learn that an alias from `commandAliases` means this command, and MUST NOT approve another project, such as the global app.
- A fork uses an independent saved source approval for an event step, task, or script when the grant covers the same content and both roots still match their pinned identities. A script in a full copy must have the original's bytes at its equivalent physical path. The approval of a TypeScript snapshot does not cover these grants.
- A prompt or `HostApprovalRequiredError` for a fork names the source app as its root and the source files as its items, and the remediation names `lando app:trust` in that app. For a request that only the copy can make, such as Git credentials for a full fork, no saved approval applies and the remediation names `--trust-project` alone.
- Approval is the remediation only when an approval is missing or declined. When a check fails for another reason, such as a replaced directory, a link that changed or cannot be followed, a setting Lando cannot evaluate, or an unreadable approval store, the error MUST name that cause and its own remediation. It still names the source app and its files.
- These rules do not cover the caller's `--mount-cwd` bind, which has its own authority (§21.7).

#### 21.4.2 Scratch mode

`apps:scratch:start --from <recipe-ref>` materializes through the standard recipe pipeline (§8.8). `<recipe-ref>` is a `SourceLocator` (§23.3); a local path resolves against the invocation's working directory, never the scratch root. A local `recipe.ts` follows the §8.8.14 consent rule, so `--trust` applies to `apps:scratch:start` and `apps:scratch:run`.

A recipe scratch has a new root and no source app, so no saved approval (§7.9) applies to it. An interactive answer, or `--trust-project` on `apps:scratch:start` or `apps:scratch:run`, covers that one scratch app for the invocation. It MUST NOT be saved, and MUST NOT approve another project, such as the one in the working directory. A prompt or `HostApprovalRequiredError` names the recipe as the caller gave it. The remediation names `--trust-project` and MUST NOT name `app:trust`. A scratch app started by an MCP tool or a Landofile event step cannot use the flag. `--trust` does not approve host access, and `--trust-project` does not let a local `recipe.ts` run.

Recipe resolution, prompt precedence, validation, fragments, and assets follow §8.8. Missing non-interactive answers fail through the recipe error contract and follow acquisition-failure cleanup (§21.10.1). The generated Landofile uses the scratch id. Scratch mode defaults to `baked` isolation (§21.7).

#### 21.4.3 Programmatic configuration mode

The `config` source requires strict authoring-wire validation, one conversion to native authoring input, and canonical preparation/composition/finalization. It MUST NOT re-decode runtime Landofiles, accept caller plans, or serialize temporary YAML only to reload it.

Copy the workspace under fork containment/exclusion rules; default isolation is `full`. The supplied document is authoritative over copied `.lando.*` and ambient local/user layers. Explicit includes and load inputs follow canonical policy inside the managed workspace. Standard scratch planning, build, and readiness apply, with session admission before materialization (§22.6).

Retain the `LoadScopedLandofile` and managed-root provenance with the handle/plan for later operations and cleanup; never rediscover copied configuration. Registry/listing summaries contain kind, root identity, and digest, not authored input or resolved secrets. Existing applied-plan persistence and orphan recovery remain authoritative.

A `config` acquisition MAY name a `workspace` mount: one authorized host directory bound read-write at the primary service's working directory in place of a copy. Template step environments select the bound directory according to §23.8. Inside a session it requires `policy.mountRoots` admission (§22.6.1).

### 21.5 `ScratchAppService` core service

`ScratchAppService` owns scope-bound acquisition, lookup, listing, lifecycle operations, and garbage collection. `ScratchAcquireInput` names the source, the independent optional fields `isolate` (an isolation mode) and `cwdMountTarget` (a container path string), global-storage policy, name, recipe answers, copy excludes (`excludes`: caller patterns for a full fork, validated by the §21.4.1 pattern schema), and foreground or detached lifetime. `ScratchHandle` carries the scratch `AppRef`, plan, source, isolation mode, and creation time.

Required behavior:

- The service belongs to the `scratch` bootstrap level and is lazy when included by higher levels.
- `acquire` binds the root, caches, host-proxy socket, routes, containers, and volumes to the caller's `Scope`. Finalization MUST destroy resources before unlinking state.
- CLI foreground acquisition uses the command scope so interruption reaches finalization.
- Destroy is idempotent after success; an unresolved id or name raises `ScratchAppNotFoundError` (§21.10).
- Destroy, GC, and acquisition-failure cleanup bring the scratch down with its applied receipt kept, withdraw its routes and certificates, retire its owned records, and forget the receipt only after all of those succeed. A retry after a partial failure therefore still recovers the plan, even when the desired plan cache is gone. A receipt the connected engine does not verify (§5.3) authorizes no native action and no authored step. GC, acquisition-failure cleanup, and scope-close cleanup MUST refuse with the placement failure and keep it. Only explicit `apps:scratch:destroy` forgets it, under the §5.3 teardown rule: after route withdrawal, and with the connected inventory it independently verifies cleaned in the same operation.
- Without an applied receipt, a cached desired plan can locate the scratch's ownership inventory and route owner but cannot authorize native teardown. Reaping checks the inventory and eligible orphans for the scratch id alone (§5.3.1), whether or not the canonical managed root (or a legacy entry's recorded root) still exists. Its `pre-destroy` evidence is `inventory` when the inventory is the only evidence.
- A missing cache does not relax provider ownership. When two providers can see the same store, neither may remove an orphan labeled for the other. A volume's coherent ownership selector identifies its provider without a separate provider label; an incoherent selector or conflicting labels never authorize removal. If a provider's records can only be forgotten, the adapter reporting an orphan does not by itself prove which provider owns it, and a service container's `dev.lando.provider` label MUST NOT be accepted as that proof: scratch service creates once forwarded an authored value for it (§21.2). An orphan with no independent provider evidence stays.
- The scratch desired plan is a regenerable record that opts into `onNewerVersion: "discard"`: an older or a newer envelope version is a miss (§12.1, §12.7.1). A miss is not permission to ignore applied state. On a miss, destroy and garbage collection MUST resolve the matching applied scratch plan before falling back to planless orphan cleanup. Unreadable ownership evidence MUST NOT be treated as absence (§5.3.1): a damaged or newer-format applied record for the scratch id is protected evidence (§5.5.2), and destroy and GC MUST refuse with the provider's diagnosis before the planless fallback, workspace removal, or registry removal, including when the runtime is offline. The registry does not record which provider ran a scratch app, so a protected shared (record-layout) receipt on any installed provider also refuses the reap; the refusal names that record and its recovery.
- Operations for one id are serialized across callers and processes by one lifecycle lock: the app mutation lock of kind `scratch` keyed by the id and its canonical instance root `<userDataRoot>/scratch/<id>/`. Acquisition holds it from the registry `acquire` write through `mark-running`, covering its own failure cleanup; explicit destroy and stop, `apps:poweroff`, foreground scope-close cleanup, and each GC reap acquire it. Scope-close cleanup reacquires the lock instead of inheriting the acquisition's hold. The lock is taken before any global or app mutation lock.
- Failures are tagged as listed in §21.14.

The service reuses the standard Landofile, planner, build, routing, certificate, and provider services.

### 21.6 Lifecycle

#### 21.6.1 The `scratch` bootstrap level

`scratch` extends `app` in the §3.2 ladder. A scratch app runs the same lifecycle as a user app, so the tier adds `ScratchAppService` to the app graph and scratch commands get the same Landofile event steps, tooling, command steps, and plugin subscribers. Building that graph MUST NOT contact a provider or start global services: `GlobalAppService` is constructed without I/O, and global services start only when a scratch operation requires them.

`bootstrap: scratch` is a valid `LandoCommandSpec` and plugin `ExecutableCommandSpec` value. Plugins MAY use it in their own namespaces; `apps:scratch:*` remains reserved for core. Library hosts MAY request it through `makeLandoRuntime({ bootstrapLevel: "scratch" })`.

#### 21.6.2 Lifecycle event scope

The `Scratch` scope extends §3.5 with every event below:

| Operation | Events |
|---|---|
| Acquire | `pre-scratch-acquire`, `post-scratch-acquire` |
| Materialize | `pre-scratch-materialize`, `post-scratch-materialize` |
| Start | `pre-scratch-start`, `post-scratch-start` |
| Stop | `pre-scratch-stop`, `post-scratch-stop` |
| Destroy | `pre-scratch-destroy`, `post-scratch-destroy` |
| Garbage collection | `pre-scratch-gc`, `post-scratch-gc` |

Payloads carry the scratch `AppRef`, source, plan where applicable, isolation and global-storage policy, detached state, trigger or destroy reason, retained artifacts, and timestamp. Standard App-scope events still fire inside Scratch-scope events with `app.kind === "scratch"`.

Destroy payloads carry the teardown plan when one is available, `reason` (`explicit`, `scope-close`, `poweroff`, `gc`, or `acquire-failure`) and `retainedArtifacts` (`volumes`, and `snapshots` as `none`, `kept`, or `unknown-owner`). Source, isolation, global-storage policy, and detached state are recorded registry values and are omitted for an unregistered orphan rather than inferred; a minimal orphan event carries only scope, app, reason, retained artifacts, and timestamp. Without a plan or registry entry, the `AppRef` root is the instance directory.

#### 21.6.3 Standard event sequence

Acquisition wraps materialization and start; scratch start wraps the standard App lifecycle and any required global-service start (§20.6.3). Every scratch destroy (explicit `apps:scratch:destroy`, scope close, poweroff, GC reap, and acquisition-failure rollback) nests `pre-scratch-destroy`, the standard stop pair, the standard destroy pair, instance-root and registry cleanup, then `post-scratch-destroy`. A failure before registry removal skips `post-scratch-destroy`. Failure to publish `post-scratch-destroy` MUST NOT restore the registry entry or imply that the instance was retained. A routed scratch start with no selectable router MUST fail before placement, certificate issuance, builds, and apply with `ScratchAppError` (operation `start`) carrying the selection reason's message and remediation, with the `ProxySetupError` as cause (§10.2). With no selectable router, scratch destroy withdraws routes through every installed router; when that withdrawal is not completed, cleanup still finishes with the §10.2 warning, without asserting route withdrawal. A selected router's failure still keeps the entry. GC reaps paint no task tree. `apps:poweroff` destroys scratch apps before stopping the global app. `--keep-scratch` suppresses every scratch destroy block and composes with `--keep-global`.

Scratch start asks for host exposures and applicable event grants together, then runs `pre-start` before building the app and `post-start` after startup readiness. The event runner uses the scratch plan and identity. Canonical event steps may invoke tooling bound to that plan. Built-ins and plugin commands can rediscover the source app and MUST be refused until they can be bound to the scratch plan. A failing start step fails acquisition and uses the same compensation and `--keep-on-failure` behavior as other start failures.

Authored teardown steps require both the desired plan and verified placement of the matching applied receipt. Forgetting a foreign record (§5.3) runs no authored steps. The standard plugin notifications still bracket cleanup. A detached scratch's desired cache can supply its container steps but does not restore invocation approvals or a fork's source pins. Steps that need those verified approvals report a warning, and cleanup still proceeds.

The authored `pre-destroy` and `pre-stop` steps run before services go down. The authored `post-stop` runs after the stop, with ephemeral steps skipped. `post-destroy` runs after resource cleanup while the scratch root remains available. An event-step error during teardown is reported and cleanup continues. Implicit teardown gives each event a 30-second deadline so a stalled step cannot hold cleanup indefinitely.

### 21.7 Mount isolation: the `--isolate` knob

`--isolate=full|baked|cwd` defines access to host files. `--mount-cwd=<path>` adds one bind. The two are independent: neither implies, changes, or conflicts with the other, and every mode combines with a bind.

| Mode | `appMount` and relative mounts | Absolute mounts |
|---|---|---|
| `full` | Resolve against the copied scratch root. Default for fork mode. | Pass through unchanged. |
| `baked` | Recipe mode (the default there): resolve against the Lando-owned materialized recipe root. Fork mode: suppressed, with the exclude shadows and nested includes that belonged to them. | Pass through unchanged. |
| `cwd` | Resolve against the cwd captured at start, in every service. | Pass through unchanged. |

Every host directory a scratch app mounts is an ordinary bind, in every mode and with `--mount-cwd`: a scratch app is never accelerated (§6.4), so on a host whose user apps sync through Mutagen its files are still bound directly. Exclude shadows and declared stores stay volumes, as in a user app.

"Relative mounts" are the bind entries planning marked `relativeTo: app` (§6.4). Under `full` and recipe `baked`, a relative mount whose source leaves the scratch root, lexically or through a symlink on an existing ancestor, is not mounted, and acquisition publishes a warning naming the service and target; the scratch root is Lando-owned, so mounting inside it exposes no host files.

An app-relative secret `file` (§6.4.1) resolves against the same root as a relative mount in each mode, except that a `baked` fork reads it from the source app and a `full` fork follows the source-layout rule in §21.4.1. It is never dropped with a warning: a `file` that is missing at the selected location fails the start with `ScratchAppError` whose `cause` is `SecretNotFoundError`, because a service MUST NOT start without a secret file it asked for. An absolute `file` passes through unchanged.

An omitted mode resolves at admission to `full` for fork sources and `baked` for recipe sources; config sources follow §21.4.3. Only an explicit `cwd` rebinds app-relative mounts to the caller's directory. Because sharing is always requested by name, no start downgrades a copy implicitly and acquisition publishes no isolation-override warning.

`--mount-cwd=<path>` does not change the mode. Validate and canonicalize the destination (§6.4) before source admission; reject a relative, root, or empty target with `ScratchAppError` (`acquire`) before registration. Apply the mode, then bind the captured cwd at exactly that canonical target in the app primary (§6.2.5). If there is no primary, acquisition MUST fail with remediation to omit `--mount-cwd`. Replace only the mount at that target. `--source` never changes the captured cwd.

An explicit `--mount-cwd=<path>` or library `cwdMountTarget` authorizes only that invocation's bind of the verified caller directory into the planned primary service at the canonical target. Lando MUST pin the native caller directory identity when it selects the cwd at acquisition and retain that witness through source resolution and materialization. It MUST recheck that original identity when certifying the bind and before applying the plan. A changed identity, source, service, or target MUST NOT use this authority. The request creates no project approval and gives no authority to any other mount or Landofile declaration (§7.9).

`--mount-cwd` is an attached-value option (§8.3): its value MUST be written as `--mount-cwd=<path>`. A bare occurrence, including one followed by another flag or by a whitespace-separated path, fails with `MalformedCliFlagValueError` (`flag: "mount-cwd"`, `issue: "missing"`, exit `2`); `--mount-cwd=` fails with `issue: "empty"`. Both carry the remediation `Use --isolate=cwd to share app-relative mounts, or --mount-cwd=<path> to add one bind.` These refusals are lexical: they precede source resolution, bootstrap, app-local plugin import, and scratch lifecycle events, and they honor a `--format=json` anywhere in the invocation.

`--isolate` accepts exactly `full`, `baked`, and `cwd`. Any other value, including the retired `none` and the reserved, unsupported `passthrough`, is a malformed `--isolate` value (`MalformedCliFlagValueError`, `flag: "isolate"`, `issue: "invalid_option"`, exit `2`) whose remediation lists the three modes. Copy exclusions apply only to fork materialization.

The library fields follow the same rules. `isolate` and `cwdMountTarget` are validated at acquisition, which also refuses wider untyped input: a mode outside the three, a non-string target, an explicitly empty target, or the retired `mountCwd` field fails with `ScratchAppError` (`acquire`) before registration. `apps:scratch:run` requests `cwd`, or `baked` under `--no-mount`, and never a target (§21.10.3).

This contract supersedes an earlier design (issue #2788) in which a bare `--mount-cwd` selected `cwd` isolation, conflicted with `full` and `baked`, and warned when it replaced a fork's default copy. One flag then carried two meanings, and the safe default depended on noticing a warning. Giving each flag one meaning removes the conflict error, the warning, and the bare form together.

Scratch planning MUST skip dependency-environment materialization before deriving mount isolation: no generated store, activation defaults, or prepare job. This applies to all isolation modes, including passthrough (§6.5.1).

### 21.8 Storage shadowing

At plan time, scratch storage obeys this rewrite:

| Written scope | Effective scope | Destroy behavior |
|---|---|---|
| `service` | `service` | Removed. |
| `app` | `app` | Removed. |
| `global` | `app` by default | Removed. |
| `global` with `--share-global-storage` | `global` | Preserved under §6.5. |

Scratch destroy also removes the scratch app's catalogued snapshots, because the ephemeral root leaves nothing else that could reclaim them; this is the one retention exception to §10.11.2. Selection uses the plan's owner key and the scratch app id together, matching the volume selector. A `--isolate=cwd` scratch binds the source tree but owns volumes under its managed instance root, so destroy never removes the source app's snapshots or leaves ownership records that make the source app unresolvable. Scratch destroy, GC, and acquisition-failure cleanup release, never delete, the scratch's shared global-cache inventory members, so its ownership inventory is removed once nothing else remains. A scratch recorded under its source app's root before scratches had their own owner root loses only its own members from that inventory, cache members included. `--keep-volumes` keeps both named volumes and snapshots; it cannot keep an anonymous volume, which leaves with its container (§6.5). Without a plan, snapshot purge is skipped and reported as `unknown-owner`.

The `scope: global` to `scope: app` rewrite is mandatory unless `--share-global-storage` is explicitly set. It MUST NOT be inferred from another flag. Scratch volumes carry the scratch labels and standard storage ownership labels using the effective scope.

### 21.9 Networking and discovery

#### 21.9.1 DNS

`<service>.<scratch-id>.internal` is the canonical internal address. Providers with `sharedCrossAppNetwork` MAY expose that address from user apps, but committed config SHOULD NOT depend on a transient scratch app (§5.4, §10.1).

#### 21.9.2 Route auto-suffix

`ScratchHostnameSuffix` is the plan-time hostname transform for scratch routes, separate from `RouteFilter` middleware. It runs after endpoint derivation and binding (§6.6). Unless overridden, it rewrites each route hostname with the scratch id before the domain, including nested and wildcard hostnames. A label that already is the scratch id, as in a default route's `<service>.<scratch id>.<domain>`, MUST be left unchanged so the label stays within the 63-character DNS limit. The transform MUST be idempotent. A generated service certificate names the published hostnames instead of the planned ones they replace, except a planned name the container itself answers to. Activation binds public route-fact descriptors against this suffixed publication table and the router's current authorities. For every routed scratch, with or without public route-fact bindings, router setup or publication failure MUST fail acquisition. `AppPlacementError` stays the top-level failure; any other failure becomes `ScratchAppError` with operation `start` that names route publication for the scratch id and retains the original cause and the router's remediation. Unless `--keep-on-failure` applies, the §21.6 acquisition-failure cleanup is attempted, including withdrawal of routes the router wrote before failing, and a cleanup failure MUST NOT replace the startup failure. Activation of a route-free or router-disabled scratch MUST NOT prepare, set up, or publish routes for that scratch; teardown follows §21.6.3. Only successful publication can fail with `authority-changed` if its authorities disagree with the prepared proof.

When the hostname ends in the configured router domain, the transform uses the label immediately before that entire domain, including multi-label domains. Otherwise, it uses the label before the final two DNS labels. A rewritten label MUST end in `--<id>`. The transform MUST shorten the label with a digest when needed to fit both 63 characters per label and 253 overall. An impossible rewrite or two distinct hostnames mapping to the same hostname MUST fail with `ScratchAppError` with operation `plan` that names the route. The final scratch plan MUST pass the application plan schema and planning policy before placement, cache writes, builds, or provider apply.

`--no-hostname-suffix` disables the transform. Repeated `--hostname` values preserve selected hostnames and MAY deliberately collide with another app.

#### 21.9.3 Exclusion from cross-app scopes

Scratch `AppFeature` code may consume permitted `globalServices.<name>.*` expressions (§20.8.3). User apps MUST NOT reference `scratchApps.<id>.*`; scratch apps are not cross-app expression sources.

### 21.10 CLI surface (`apps:scratch:*`)

| Canonical id | Alias | Contract |
|---|---|---|
| `apps:scratch:start` | `scratch:start`, `scratch` | Acquire from exactly one of `--fork` or `--from`; foreground by default, detached with `--detach`. |
| `apps:scratch:stop` | `scratch:stop` | Stop and destroy the selected scratch or the current foreground scratch. |
| `apps:scratch:destroy` | `scratch:destroy` | Force resource destruction; `--keep-volumes` retains named volumes for inspection. |
| `apps:scratch:list` | `scratch:list` | List registry entries and provider-label orphans; JSON is the canonical machine form. |
| `apps:scratch:info` | `scratch:info` | Report mounts, network, service endpoints, and confirmed routes for the scratch selected by id or name; supports `--format`. |
| `apps:scratch:logs` | `scratch:logs` | Stream logs with standard service, follow, tail, and since filters. |
| `apps:scratch:run` | `scratch:run`, `run` | Run one command in a scope-bound toolbox scratch (§21.10.3). |
| `apps:scratch:gc` | `scratch:gc` | Report orphans; `--prune` reaps them. |

Every id-addressed command (`stop`, `destroy`, `info`, and `logs`) and the `ScratchAppService` by-id methods (`resolveById`, `info`, `start`, `stop`, `destroy`) resolve their argument through one engine resolver over the registry. The exact registry id wins. Otherwise the argument is sanitized with the same function, and the same 25-character base limit, that builds ids from `--name` or the source name, and the registry entries whose id is `scratch-<sanitized>-<6 hex>` are the matches. Exactly one match selects that scratch. Several matches fail `ScratchAppNotFoundError` with the candidate ids, sorted, in `suggestions` and a remediation naming them; the resolver never picks one. No match fails `ScratchAppNotFoundError` whose `suggestions` hold the registered ids that start with the argument or whose base shares a prefix with it, with the `apps:scratch:list` remediation. The registry stores no name field; the id is the only name record. Poweroff's reap of discovered ids stays exact.

`apps:scratch:logs` resolves the registry handle and that root's exact applied plan; it never reads the acquisition plan cache. Leftovers (§5.3.1) are read as for `app:logs` (§8.2). With no applied plan, as after a failed first start kept with `--keep-on-failure`, it reads the leftovers of the first installed provider that holds any; with none, it validates `--since` and returns no lines, a requested service fails as an unknown name, an unknown id fails with `ScratchAppNotFoundError`, and orphan or ownership refusals propagate unchanged.

`apps:scratch:info` reports `routes` only when the scratch declares enabled routes; the list holds the routes the router confirms and is empty when none are confirmed. A missing or discarded desired-plan cache does not suppress routes from a readable owned applied plan. Each `ScratchPublishedRoute` entry carries `service` and the served route address fields it shares with `ServiceRoute` (§6.10): `host` (the published route hostname after the §21.9 hostname transform, lowercase), `protocol`, `port`, `pathPrefix`, and `hostMatch`. An entry with `hostMatch: exact` also carries `url`; an entry with `hostMatch: pattern` MUST NOT, because a wildcard hostname pattern names no single URL. Entries are router-confirmed publications, not `ServiceRoute` rows: they carry no `binding`, `state`, `endpoint`, or `alternateUrls`. Text output prints an exact entry as its URL and a pattern entry as the scheme-less `host[:port][pathPrefix]` labeled with its scheme and `pattern`.

Every command uses `scratch` bootstrap. `apps:list --include-scratch` adds running scratches; `apps:list --all` includes all app kinds of this installation (§8.2). `apps:poweroff` destroys scratches by default; `--keep-scratch` opts out and composes with `--keep-global`. When scratches would be destroyed it asks once, before stopping anything, and lists them (§8.3.1). An answered question covers only the instances found when it was asked: one that appears later is kept, reported in `keptScratchApps`, and keeps the managed runtime running. With no scratches there is nothing to ask, so an unattended `apps:poweroff` still completes. `--yes`, and `yes: true` on the exported `poweroff()`, destroys every scratch the run finds; the export refuses scratches with neither that nor `keepScratch: true`.

#### 21.10.1 `apps:scratch:start` flags

Behavior-defining flags are `--fork`, `--from`, `--source`, `--isolate=full|baked|cwd`, `--mount-cwd=<path>`, `--share-global-storage`, `--no-hostname-suffix`, `--hostname`, `--name`, `--exclude`, `--no-local-overrides`, recipe-answer and interaction flags, `--trust`, `--trust-project` (§21.4.1, §21.4.2), `--detach`, `--keep-volumes`, and `--keep-on-failure`.

`--exclude` is repeatable, takes one pattern per occurrence, adds to the rules in `.lando/fork-ignore`, and is valid only for a full fork (§21.4.1). An occurrence with no value is a usage error from the flag parser. An explicitly empty value (`--exclude=`) reaches the shared check and fails with `ScratchAppError`, operation `acquire`, and exit code 1.

Foreground mode owns the scratch in the command scope and blocks until exit, interruption, or a `CommandStop` request (§8.3), such as MCP's at client EOF. A stop ends only that wait, never acquisition: a stop requested earlier lets acquisition finish, and the command scope then destroys the scratch and the command returns its foreground result. Detached mode records the identity, source, isolation, policy, owner, and start state in `<userDataRoot>/scratch/registry.bin` and returns. `--keep-volumes` applies to foreground and explicit stop cleanup but MUST NOT prevent `apps:poweroff` cleanup. `--keep-on-failure` retains failed state for explicit inspection and destruction.

Scratch startup MUST pass the shared §6.7 readiness barrier before reporting success, returning a started handle, marking the registry running, or executing `apps:scratch:run` tooling. One interruption-safe compensation boundary covers acquisition after registry registration through `mark-running`. Before resources can exist, compensation removes only the scratch root and registry entry, with the usual lifecycle events but no provider or router work. After that point it also attempts to reap any routes, containers, and applicable volumes created during acquisition. Cleanup MUST NOT remove the scratch source root. `--keep-on-failure` skips compensation and adds `scratchId` to a primary `ScratchAppError`; it does not retain a scratch rejected by a version constraint or by a changed fork-ignore file (§21.4.1). When a service of a retained scratch stopped during start, or a failed dependency blocked one at its gate, the remediation MUST name `lando scratch:logs <id> -s <service>` for the service that stopped or the dependency that failed. When such a scratch is not retained, the scratch error and its cause MUST both advise correcting the source Landofile or retrying with `--keep-on-failure` instead, because cleanup removes the logs and reports print the advice of the whole cause chain; the captured log tail stays on the cause. That replacement covers every `ServiceNotReadyError` of the scratch's own services except `inspect-failed`: its `lando doctor` advice names no logs and MUST stay on both errors, retained or not. Both are decided from the failure's typed fields. Any other start failure, such as an occupied port, a failed image pull, or a gate blocked by a database credential failure (`operation: "database-credential-convergence"`, whose advice names no logs), keeps its own remediation in either case.

Scratch acquisition uses terminal database startup classification (§6.7) only, not the user-app pre-mutation gate or `dataVersionChanges` (§6.15). The classified `dataVersion` finding stays on the startup error under `ScratchAppError.cause`, including if the failed scratch is cleaned up.

If acquisition compensation fails, the original failure keeps its tag and stays primary. Report the cleanup failure as an additional error with role `cleanup` and a `ScratchAppError` carrying `operation: "cleanup"`, `scratchId`, and remediation to run `lando scratch:destroy <id>` if the scratch is still listed. The cleanup error MUST NOT imply that a scratch was retained when only the final notification failed. The user-app and global-app retention policy of §6.7 does not apply to scratch apps and MUST NOT suppress scratch cleanup. Scratch remediation MUST address the scratch identity and MUST NOT prescribe `lando start`.

#### 21.10.2 Top-level alias reservation

The `scratch:` prefix, bare `scratch`, and bare `run` are reserved under §8.1.2. Conflicting plugin aliases raise `CommandAliasConflictError`; user alias overrides MAY remap plugin claims. Reserved tooling names are rejected outright by lint and planning as `landofile.tooling` issues (§7.8). Canonical `apps:scratch:*` ids remain callable.

#### 21.10.3 `apps:scratch:run` and the disposable tool runner

`apps:scratch:run` is a thin `ScratchAppService.acquire` surface, not a separate lifecycle. It defaults to the bundled `toolbox` recipe and cwd isolation. Without `--service`, it MUST target the app primary (§6.2.5). If there is no primary, it MUST fail with remediation to pass `--service`. `--from`, `--service`, and `--no-mount` select another recipe, target, or baked isolation.

Arguments after `--` pass verbatim to provider exec. Stdin and PTY follow the §8.2 host-stdin rule, and agent context follows §6.9.1. In human-result formats, acquisition progress renders first and is retired before the tool starts (§8.9.2), then tool output streams live through the unified sink with value-only byte-exact redaction (§3.7, §8.2). Acquisition narration, including the TTY live region, MUST use stderr. In human-result formats, stdout MUST contain only tool output under that sink. JSON uses the §8.11.3 frames and YAML emits one terminal envelope. The tool exit code becomes the command exit code and is not a tagged Lando failure. Scope close attempts to destroy the scratch on success, failure, or interruption. `--keep` converts it to a detached scratch; human output names the kept id on stderr, apart from the tool's stdout. There is no warm pool (§21.15).

### 21.11 Cleanup, registry, and orphan reaping

The `scratch-registry` at `<userDataRoot>/scratch/registry.bin` (§12.1) is the active-process source of truth. Entries identify the scratch, source, isolation, global-storage policy, detached and owner state, managed paths, lifecycle status, and timestamps. Acquisition records state before provider operations, marks running after start, and removes the entry after destroy. A destroy that fails after `pre-scratch-destroy` and before registry removal records `destroyed-pending-cleanup` best effort, without replacing the original failure. GC treats that entry as a candidate whatever its owner liveness or detached state.

Registry updates MUST use the canonical atomic, lockable `StateStore` contract (§12.7). `apps:scratch:gc` combines four authorities:

1. Registry entries whose recorded owner is no longer alive, and entries whose instance directory is missing, are candidates; so are instance directories with no registry entry.
2. Provider resources labeled `dev.lando.scratch=TRUE` whose scratch id is absent from the registry are candidates.
3. Canonical scratch ids with build output under `<userDataRoot>/builds/scratch/<id>/` and no registry entry are candidates.
4. Provider ownership inventories, listed through `RuntimeProviderRegistry.listResourceOwnership` (§5.3.1), whose canonical owner root is a scratch's managed root `<userDataRoot>/scratch/<id>/root` and whose id has no registry entry are candidates. An inventory under any other root, such as one a scratch recorded under its source app before scratches had their own owner root, is skipped. An unreadable inventory fails GC instead of disappearing from the scan.

Volume reaping deletes each volume under its exclusive physical-volume lock with the generation re-proven, one provider at a time. A volume already gone is retired; a replaced one is left and its scratch stays a candidate.

A GC reap without an applied receipt resolves ambiguous observations only after owner cleanup has run. A service or volume that an adapter observed without proof of ownership (§21.5) and that still exists then is reported in `skipped` with its kind, its name, and the reason `owning provider could not be verified`. One that is gone by then, such as an alias of a resource its owner removed under a different socket spelling, MUST NOT be reported. A scratch with such an entry is not finalized: its id MUST NOT appear in `reaped`, its managed root, registry entry, and ownership records MUST stay, and it remains a candidate. Recovery is to make the owning provider able to reach the resource and prune again. GC MUST NOT infer an owner to finish the reap.

Without `--prune`, GC reports `inspected`, the candidate ids as `candidates`, and empty `reaped` and `errors`, and exits successfully. With `--prune`, it reports the same `candidates`, takes each candidate's lifecycle lock (§21.5), re-evaluates the id, skips one that stopped being a candidate, and destroys the rest through the scratch reaper, which removes managed host state including the id's app-step results and transcripts. `reaped` holds only the ids whose reap finalized. `skipped`, present only when non-empty, holds the resources a reap left in place. A repeated prune is safe, and after every candidate finalized it finds no work. It is not guaranteed to converge: a candidate retained for a replaced volume, a retained container, or an unverified owner stays a candidate until that cause is resolved.

The registry walk MUST NOT replace the provider-label scan, and the provider-label scan MUST NOT replace the registry walk. The combined protocol recovers both lost registry entries and host-only artifacts. The JSON report is the canonical machine shape and GC is safe for unattended use.

### 21.12 Library mode

`makeLandoRuntime({ scratch })` is the library-mode acquisition form (§16.3). Supplying `scratch` acquires the app in the runtime `Scope`; finalization destroys it. Omitting the option preserves the non-scratch runtime contract.

`runtime.scratch(input)` exposes manual acquisition through `ScratchAppService`. Both forms delegate to the same acquisition, so `isolate` and `cwdMountTarget` have one parser and one default policy (§21.7); test doubles apply that policy rather than their own. Hosts creating successive scratches SHOULD reuse one runtime. The §13.1 library contract suite MUST verify that repeated acquisitions do not accumulate per-acquisition overhead.

### 21.14 Errors

Every error is tagged and includes remediation:

- `ScratchAppError`, the umbrella for state-transition failures, including materialization, registry, start, and recipe prompt failures
- `ScratchSourceUnresolvedError`
- `ScratchAppNotFoundError`
- `ScratchAppIdInvalidError`
- `ScratchRunTargetError`
- `RouteUrlBindingError` with `no-route`, `router-unsupported`, or `authority-changed` for public route-fact binding failures. `retained-consumer` is specific to selected user-app start and selected relaunch. An unavailable router is still a `ProxySetupError` wrapped in `ScratchAppError`, not a binding error.

A secret `file` the scratch cannot read (§21.7) is a `SecretNotFoundError` wrapped in `ScratchAppError`.

A recipe prompt failure (`RecipeMissingAnswerError`, `RecipePromptValidationError`, `InteractionRequiredError`, or `PromptValidationError`) is wrapped in `ScratchAppError` with the scratch source, naming the prompt to answer when the failure identifies it; a recipe that is not found (`RecipeManifestNotFoundError`) is reported as `ScratchSourceUnresolvedError`. Every other recipe failure, including a manifest that cannot be read or parsed or is invalid (`RecipeManifestParseError` or `RecipeManifestValidationError`) and a reference that is refused or unsupported (`RecipeSourceError`, `RecipeTrustRequiredError`, or `NotImplementedError`), is wrapped in `ScratchAppError` with the recipe error as its `cause` and that error's remediation; a malformed Git reference is refused before resolution, so its `ScratchAppError` (`operation: "acquire"`) has no `cause`. This surface also uses the shared `CommandAliasConflictError` tag (§8.1.2). Corrupt registries are quarantined and recovery invokes label-driven GC. A scope-close finalizer failure MUST publish a `message.warn` event with code `LANDO_SCRATCH_CLEANUP_FAILED`, the scratch id in `context.scratch`, and remediation explaining how to retry destroy if the scratch is still listed.

### 21.15 Non-goals

- CoW, overlay, and passthrough isolation are outside this contract; they require a provider capability and a cross-platform contract that do not exist here.
- Scratch fleets are not a primitive; callers may compose independent detached acquisitions.
- Fork mode has no hot reload from source changes.
- Scratch apps are not cross-app expression sources.
- `<userDataRoot>/scratch/` is not independently relocatable; changing `<userDataRoot>` relocates it (§7.5).
- A persistent agent is a non-goal and does not change scratch lifetime (§14.2).
- `apps:scratch:run` has no warm toolbox pool; `--keep` or a normal app provides persistence.
- Plugins MUST NOT acquire scratches during install. They MAY contribute recipes or `globalServices:` that user-initiated scratches consume.
