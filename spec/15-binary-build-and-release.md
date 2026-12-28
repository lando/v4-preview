# Lando v4: Binary Build and Release Engineering

> **Part 15 of 22** · [Index](./README.md)
> **Read next:** [16 Deprecation and Surface Evolution](./16-deprecation-and-surface-evolution.md)

This part specifies how the §13 distribution artifacts are built, signed, published, installed, and updated.

---

## 17. Binary Build and Release Engineering

### 17.1 Build pipeline

Each release produces the compiled binaries in §13.5 and the `@lando/core` library package from one source tree at one version. `scripts/release.ts` is the single orchestrator and MUST run these stages in order:

| # | Stage | Binary | Library |
|---|---|---|---|
| 1 | Codegen through `scripts/codegen.ts`, followed by the deprecation gate from §18.7 | Yes | Yes |
| 2 | Static container-helper checks and builds through `bun run scripts/build-container-helper.ts --test` | Yes | Yes |
| 3 | Type-check | Yes | Yes |
| 4 | Lint and format checks | Yes | Yes |
| 5 | Test gates from §13 | Yes | Yes |
| 6 | Public schema and type artifacts | Yes | Yes |
| 7 | Library bundle for every `package.json#exports` entry | No | Yes |
| 8 | Main-binary compile through `scripts/build-compiled-binary.ts` with bytecode | Yes | No |
| 9 | Platform-supported symbol stripping with external sourcemaps retained | Yes | No |
| 10 | Platform signing | Yes | No |
| 11 | macOS notarization | macOS only | No |
| 12 | Checksum and update manifests | Yes | Yes |
| 13 | SBOM, provenance, and cosign signatures | Yes | Yes |
| 14 | GitHub Release upload and npm publish | Yes | Yes |

Stages MAY be skipped only where the artifact-family columns permit and MUST NOT be reordered. The container-helper stage MUST precede typecheck, tests, library bundling, and compilation. It runs a gofmt check, Go vet, tests, and static Linux x64/arm64 builds inside a Lando builder container, with no host Go requirement. A non-empty `LANDO_CONTAINER_HELPER_DIR` MAY replace that build with prebuilt helpers from the same commit, such as the CI `container-helper` artifact; the stage MUST log the selected directory. Any failure halts the pipeline and surfaces a tagged release error with stage, target, commit, workflow, and remediation.

The orchestrator MAY use `Bun.$` for shell-shaped work and `Bun.spawn` for argv-precise tools (§3.4). Every release-shaped main-binary compile MUST use `scripts/build-compiled-binary.ts`; helper binaries without OpenTUI MAY use plain programmatic `Bun.build({ compile })`.

The main binary MUST embed Bun's `--disallow-code-generation-from-strings` so `eval()` and the `Function` constructors throw in every run. It MUST NOT embed the `=strict` level: in a compiled executable that level refuses every JavaScript or TypeScript module imported from disk, and the binary imports programmatic Landofiles (§7.1.1), `recipe.ts` (§8.8.14), and installed plugins (§9.7) that way. `BUN_BE_BUN=1` re-entry runs plain Bun without the flag.

Local rehearsal MUST support any pipeline prefix without publishing credentials. Credentialed stages are skipped with a clear warning; local compilation supports the host target. Platform compile, sign, and notarize jobs run in parallel after shared stages, then manifest and publish stages reconverge.

The full single-target pipeline through supply-chain artifacts MUST complete in under 10 minutes on the §17.8 reference Linux runner. A full release MUST complete within the §17.9 limits.

The deprecation gate runs immediately after codegen. For Lando-owned surfaces, it MUST fail if a `removeIn` surface remains in the release that removes it, if a notice is overdue, or if an unscheduled notice is older than 12 months (§18.7). The shared schema enforces structure and `removeIn` strictly later than `since` for every author.

### 17.2 Codegen catalog

`scripts/codegen-catalog.ts` is the machine-readable ordered catalog consumed by `scripts/codegen.ts`. Every entry has exactly one ownership class: `committed-pin` or `derived`. Identical inputs MUST produce byte-identical outputs.

| Generator | Inputs | Outputs | Gate |
|---|---|---|---|
| `build-guide-scenarios` | Executable-guide MDX and guide cases | Generated guide scenarios and index | Derived regeneration, typecheck, tests |
| `build-recipe-readmes` | `recipes/*/README.mdx` | Prose-only scaffold READMEs | Derived regeneration and scaffold validation |
| `bundled-plugins` | Plugin workspace and ship list | Static bundled-plugin and renderer indexes | Derived drift and import-boundary tests |
| `mutagen-versions` | Mutagen version and pinned artifact metadata | `mutagen-versions.json` | Committed-pin offline invariants; live publish verification |
| `tomcat-catalog` | Committed paired image pins and reviewed Apache configuration baselines | Ignored embedded Tomcat configuration catalog | Offline hash and template validation; focused live compatibility matrix |
| `node-releases` | Committed Node release-schedule pin | Ignored embedded Node release table | Offline generation and version-inference tests |
| `provider-images` | Pinned provider image table | Generated provider-image table | Derived drift and provider tests |
| `compose-fixture-manifest` | Compose fixtures | Fixture rejection manifest | Derived drift and fixture tests |
| `bundled-recipes` | Recipe ship list and manifests | Static recipe index; target embedded recipe assets | Derived drift and recipe tests |
| `bundled-templates` | Template ship list and `templates/*/template.yml` | Static template index and embedded template trees | Derived drift and template tests |
| `schema-snapshot` | Public schema, command-result, and bundled-manifest registries | Schema artifacts, references, fixtures, package mirrors | Derived regeneration and schema compatibility |
| `setup-plugin-flags` | Ship list and setup contributions | Setup flag metadata | Derived drift and command tests |
| `mcp-allowlist` | Built-in command registry metadata and bundled command descriptors | MCP command allowlist | Derived drift and registry tests |
| `host-proxy-allowlist` | Command registry metadata | Host-proxy command allowlist | Derived drift and contract tests |
| `command-registry-manifest` | Built-in command registry and topics | Embedded manifest and command-id list | Derived drift and registry completeness |
| `compiled-decoders` | The fixed hot-path schema AST list in `core/src/cli/compiled-decoder-targets.ts` and the pinned Effect version | Gitignored generated decoder module plus declaration under `core/src/cli/generated/` (§12.5.1) | Derived regeneration, compiled-decoder parity, perf gates |
| `bundled-command-descriptors` | Ship list, bundled plugin manifests, and their command modules | Cold-safe bundled command descriptor table | Derived drift and descriptor parity tests |
| `config-key-candidates` | Global config and Landofile schemas | Cold-safe config key table for shell completion (§8.4.3) | Derived drift and key parity tests |
| `command-reference` | Command registry, manifest, and bundled command descriptors | CLI command reference for built-in and bundled plugin commands | Derived regeneration and docs build |
| `compose-key-matrix` | Compose dispositions | Compose compatibility reference | Derived regeneration and docs build |
| `config-lint-rule-reference` | `CONFIG_LINT_RULES` descriptors | `docs/reference/config-lint-rules.mdx` | Derived regeneration, reference-rendering tests, and docs build |
| `warning-code-reference` | `COMMAND_WARNING_CODES` | `docs/reference/warning-codes.mdx` | Derived regeneration, reference-rendering tests, and docs build |
| `php-extension-reference` | PHP extension recipes and pins | `docs/reference/php-extensions.mdx` | Derived regeneration and docs build |
| `opentui-native-stubs` | Native-root catalog, release targets, installed OpenTUI metadata, lockfile | Target mapping and non-target stubs | Derived drift and per-target relocated smoke |
| `php-base-images` | PHP prerequisites and supported versions | Versioned PHP Dockerfiles | Derived drift and image tests |

Network-dependent maintenance generators for runtime bundles, Compose vendor bytes, upstream Compose fixtures, paired Tomcat images/configuration, PHP extension pins, and the Node release-schedule pin remain outside `bun run codegen`; their dedicated workflows or maintainer commands own pin updates and live verification. Planned error, event, service, template-step, API-report, acceptance-index, Mutagen-client, and plugin-template generators remain deferred until corresponding scripts exist.

The explicit `update:tomcat` command MUST verify the multi-platform image index, required Linux architectures, release identity, each image major's `CATALINA_HOME=/usr/local/tomcat` configuration, and the matching immutable Apache baseline before writing paired inputs. Same-version image rebuilds count as updates. The update report MUST distinguish a same-version image rebuild from a release change and MUST NOT present an unchanged major as updated. Network or validation failures MUST leave existing inputs untouched. Upstream API requests that share a per-address limit on hosted runners MUST use the workflow's token when one is available, and a refused unauthenticated request MUST name the variable that supplies it. Image pins, baseline XML, and upstream notices remain committed; the embedded TypeScript catalog is derived offline. Every codegen consumer, including standalone CI jobs, MUST materialize that catalog before importing bundled plugins. Dedicated maintenance automation MAY propose paired changes after focused checks and MUST request live compatibility checks for supported majors, but MUST NOT auto-merge. Upstream drift requires maintenance review, not network discovery during normal builds or app startup.

Node release maintenance refreshes codenames, LTS dates, and end dates for the supported majors only. It MUST NOT add or remove a supported major; when a Node major outside that set enters LTS, the proposal reports it for a separate reviewed catalog change, and a run with no proposal to carry that report fails so the automation's tracking issue records it.

The weekly default-branch stock freshness canary reports stock catalog and default image age, mapped upstream release lifecycles, and third-party container images pinned in executable guide fixtures. It is advisory, not a pull-request or release gate, and MUST NOT edit pins: a same-shape newer tag is a candidate only. It maintains one bot-owned advisory issue updated only when its findings fingerprint (actionable findings and incomplete lookups, ignoring day counts) changes, never closed or overwritten on major lookup outages, and closed only when every stock, upstream, and guide-image check is clean with no incomplete lookup. A lookup it could not complete, including an unfollowable tag-list continuation, MUST NOT be reported as current; skipped references such as digest pins and unsupported registries do not hold the issue open unless their age lookup failed. It does not detect registry moves or deprecations.

Compose-vendor, Tomcat, Node release, Xdebug, PHP extension, test-timings refresh, nightly automation, and `ci` runs triggered by a push to `main` MUST share failure-issue reporting that searches open issues by title, matches the exact title, comments on the oldest match, and creates an issue only when none is open. Each reporter MUST run after every run that was not cancelled as a whole and MUST treat every dependency result other than `success` or `skipped` as failed, including `cancelled` (a job stopped by its timeout), GitHub's undocumented `abandoned` (a lost runner), and any result it does not recognize; when no job failed it MUST NOT create or comment on an issue, and a run cancelled as a whole files nothing. When no job failed, each reporter MUST close every open exact-title issue with a comment linking the run, unless a run of the same workflow on `main` with a higher run number already concluded `failure` (nightly and `ci` compare only runs of the same event); closing is best-effort and MUST NOT fail the run. The maintenance reporter MUST run only on `refs/heads/main`, where its `bump` job runs, so a skipped run elsewhere cannot close an issue. Each report MUST link the run and name the failed jobs, marking a cancelled job as timed out or cancelled and any other non-`failure` result with its name. For a bounded number of failed jobs it MUST also name the failing step and quote the end of that job's log up to the failure, fenced as untrusted text, within time and size bounds that leave room to file; when the jobs or logs cannot be read, or GitHub rejects the quoted body, it MUST still file the report without them. Nightly MUST report only for scheduled runs on `refs/heads/main`, including when other dependencies were skipped; its reporter MUST need every other nightly job, use the title `nightly automation failure`, and assign newly created issues to `AaronFeledy`. The `ci` reporter MUST report only for `push` runs on `refs/heads/main`; it MUST need every job the merge gate validates plus the gate itself and the docs deployment, use the title `main CI failure`, and assign newly created issues to `AaronFeledy`. Pull request, merge-queue, and manual `ci` runs MUST NOT report. The push concurrency group never cancels an in-progress push run, and a queued push run replaced by a newer push never starts, so a superseded push files nothing. Every workflow MUST grant `issues: write` only to its reporter job, which also gets `actions: read` for those logs; nightly retains workflow-level `contents: read`. A caller of the reusable maintenance workflow grants the union of what its called jobs request, because a called job cannot exceed its caller; inside that workflow only the reporter job receives `issues: write`.

Compose-vendor, Tomcat, Node release, Xdebug, PHP extension, and test-timings refresh maintenance automation MUST own the rolling PR's title and, in the body, only the report that ends at the first line starting with `<!-- maintenance-report:end -->` and starts at the nearest preceding line starting with `<!-- maintenance-report:start -->`, preserving reviewer text outside that section; a body without such a pair MUST be replaced by the marked report. It MUST NOT force-push the rolling branch. It MUST push the rolling branch and create or edit the PR with a repository-scoped GitHub App installation token, so the PR's own `pull_request` checks start without approval, and MUST NOT fall back to `GITHUB_TOKEN`. It MUST mint that token only when it has a proposal to publish, and only in a job that runs the default branch's publisher without installed dependencies and receives the proposal as data; proposal hooks, test selections, and rolling-branch code MUST NOT run in that job, and the publisher MUST refuse a proposal that changes paths outside the owned paths. A caller MAY supply a verify hook. It runs with the proposal applied on Linux x64 and arm64, without the token, and a failure MUST prevent publication. It MUST push only when the proposal's owned content differs from the published branch, so merging `main` alone neither pushes nor restarts the PR's checks. Compose-vendor automation MUST run the coverage gate while building its proposal report and lead with the result, including the gate output and the steps to fix it when the gate fails. It MUST NOT classify keys automatically or block or fail the proposal because the coverage gate fails.

Workflows under `.github/workflows/` and local composite actions under `.github/actions/` are maintained directly; no generator emits them. Every third-party action MUST be pinned to a full commit SHA labeled with its exact release (`owner/repo@<sha> # vX.Y.Z`), and Renovate moves those pins in place. `core/test/build/workflow-job-env-contexts.test.ts` and `check:test-ownership` check YAML validity, pinning, local action references, and test-selection bindings.

Pin manifests and workflows remain committed. Pure build products are derived and need not be Git sources of truth. `bun run codegen` runs the catalog in dependency order; `bun run codegen:check` is the pure-drift gate. Semantic gates such as schema compatibility, guide coverage, public transcripts, and boundaries remain separate.

### 17.3 Asset embedding

Build-known assets MUST be embedded and runtime-installed plugins remain external validated modules (§9.7). The in-container helper is a build-known asset: one statically linked Go executable per Linux architecture (x64, arm64), built with Lando from a pinned builder image (§2.1) and embedded gzip-compressed and named by its SHA-256. The same executable serves the host-proxy `lando` client, the provider log-file reader, the supervised `exec-run` process tree for TTY and non-TTY commands and its `exec-signal` control command (§5.3), the `service-run` command supervisor (§5.3), the job scheduler `schedule-serve` and its manual-run client `schedule-run` (§5.3, §6.2.2), the `park` holder of a parked service (§5.3, §6.2.6), the health and readiness probes (`probe-http` and `probe-tcp`, with `probe-tcp` optionally execing a trailing argv after its dial, §6.7), the `init-volume-roots` fresh-volume root initializer (§5.5.2), and the scaffold commands exposed as stable PATH names. The helper build embeds the zone data of the pinned builder's Go distribution (`lib/time/zoneinfo.zip`) in the executable; the scheduler times jobs with it, reading the image's zone database only for a zone it lacks (§6.2.2). A compile refuses helper binaries older than their sources. Prebuilt helpers named by `LANDO_CONTAINER_HELPER_DIR` are checked the same way when the directory carries the `source-digest` record the helper build writes: a digest that differs from the current sources fails the compile with the rebuild command. A directory without that record, such as a test stub, is trusted as given, so release builds take that path only for helpers built from the same sources. The check runs at compile time only; the compiled binary never hashes helper sources. The binary extracts and verifies the matching executable under the user cache on first use; it never reads helper sidecars next to the executable. Beside the content-addressed executables in that per-architecture directory it publishes stable-path text assets: the immutable command shims and login-profile stub that providers bind into services, the login-profile hook body that the stub sources through the helper directory mount (§6.4), and one hard link per role under `engines/`, which is how a supervised service's create-time `Entrypoint` reaches the current helper without putting its digest in create-config identity. The shims and stub never change content; the hook body is replaced atomically when its bytes change, so running containers read the new body without recreation, and an engine link is republished by an atomic rename so a running container always executes one complete helper. `ContainerHelperAssets` resolves the helper directly rather than through `EmbeddedAssetService`, because it needs an executable file on disk, not bytes. Small JS-shaped data uses static JSON or generated TypeScript imports; binary data and file trees use `Bun.embeddedFiles`. `EmbeddedAssetService` presents the same JSON, byte, and virtual-filesystem contract in compiled and library modes, with library mode reading package assets from disk. Runtime code MUST NOT walk `node_modules` or rely on `import.meta.dir` for assets expected inside the compiled binary.

Author modules are not assets: they and their dependencies stay on disk (§7.1.1). The standalone compile MUST therefore let the embedded runtime read `package.json` metadata for modules imported from outside the binary, so package `exports`, `imports`, and conditions resolve as they do from source. Keep Bun's ambient `.env`, `bunfig.toml`, and `tsconfig.json` autoload disabled. Bun startup MUST NOT read or report diagnostics about an ambient `package.json` in the working directory or its ancestors. This does not restrict a command that explicitly reads project files as part of its work.

The authoring kit (§9.10) is a build-known, compressed asset containing the locked SDK and authoring-tool dependency closure and the TypeScript compiler for the selected release target. Package versions come from the same installed build inputs as Lando, with workspace-only references normalized for the standalone project. The asset retains the required license and notice material and excludes generated compiler build-info artifacts. Its identity is verified before preparation, and the kit's npm package inventory contributes to release notices and binary SBOM components. Source and compiled authoring use the same package contents; compiled Lando does not obtain them from a checkout or adjacent `node_modules`. Kit loading and materialization occur only for authoring operations, outside the cold path.

The main-binary build applies a target-specific OpenTUI rule: exactly one of the eight catalog native packages resolves normally for each of the six release targets (§13.5), while the other seven exact package-root imports resolve to generated throwing stubs. `@opentui/core/testing`, relative imports, and unknown imports MUST remain untouched. The relocated binary MUST embed only the matching shared library in `$bunfs`, with no native sidecar or adjacent `node_modules`; the native asset remains lazy behind the default TTY renderer path. Musl roots stay in the catalog but are not release targets.

### 17.4 Signing and notarization

Every released artifact MUST be signed; self-signed artifacts are limited to local rehearsal.

| Platform | Required mechanism |
|---|---|
| macOS | Developer ID Application signing with hardened runtime, followed by `notarytool` notarization and stapling. Notarization failure blocks release. |
| Windows | Authenticode with trusted timestamping plus a cosign signature over the same bytes. |
| Linux | GPG- and cosign-signed SHA-256 and SHA-512 checksum manifests; ELF binaries are not signed inline. |

Installers and self-update MUST verify checksums and signatures. Trust roots are embedded or vendored as appropriate, active fingerprints are published, and rotation MUST be bootstrapped by a release trusted by the previous roots.

### 17.5 Supply-chain artifacts

Every release publishes a CycloneDX SBOM, SLSA v1.0 provenance for each binary, and keyless cosign signatures and certificates for every binary. The SBOM covers dependencies, bundled plugins and recipes, Bun, the Go standard library linked into the in-container helper, and `@lando/sdk`; provenance identifies the source commit, workflow, build inputs, and generated artifacts. Releases target SLSA build level 3.

Binary and library distributions MUST carry the license notices of compiled-in third-party code, including the Go standard library in the container helper.

The pipeline SHOULD produce reproducible binaries from identical source, Bun version, plugin set, and codegen outputs. Weekly independent rebuild drift triggers a release advisory but does not retroactively invalidate signed artifacts.

### 17.6 Self-update

`lando update` MUST:

1. Resolve `stable`, `next`, or `dev` using the §7.6 precedence rules.
2. Fetch and verify the signed channel manifest before trusting any field.
3. Compare installed, latest, and minimum compatible versions.
4. Select the current platform artifact and fetch its binary, checksum manifest, and signature.
5. Verify all signatures and checksums against embedded trust roots before replacement.
6. Replace only the Lando-owned executable recorded in the install record atomically, probe the new version, and re-exec.
7. Restore the single prior backup if launch probing fails; `lando update --rollback` invokes the same rollback path.

#### 17.6.1 Update manifest

`UpdateManifestSchema` is published by `@lando/sdk/schema`. Its load-bearing fields are `channel`, `latest`, `released`, `minimum`, per-platform binary URL/checksum/size records, checksum URLs and signature, and release notes. Stable URLs live under `https://update.lando.dev/v4/<channel>.json`; each manifest has a cosign signature. Binaries older than `minimum` MUST refuse auto-update and direct the user to manual installation. The updater records each channel's last accepted `latest` under the user data root and MUST reject a verified manifest whose `latest` is older, so replaying an earlier signed manifest cannot roll a channel back; clearing the user cache root MUST NOT reset that floor (§12.1). The freshness check and the floor advance are one compare-and-advance under the floor record's advisory lock, and every writer, including success and failure bookkeeping, merges so a channel's floor never decreases, even when two updates overlap. An unreadable or unrecognized floor record fails the update rather than reading as empty. Two versions are in play and MUST NOT be confused: the signed manifest's release version (`latest`) and the local floor record's envelope version. A floor record with a newer envelope version (§12.7.1) fails the update with `UpdateNetworkError` whose `cause` is the `StateStoreError` and whose remediation is the store's upgrade advice, never the corrupt-file advice; it MUST NOT be read as empty, rewritten, or allowed to reset the replay floor.

#### 17.6.2 Atomic replace and rollback

The updater MUST resolve the Lando install record and reject foreign ownership. On POSIX it uses a same-filesystem atomic replacement while retaining one backup, and restores inherited stdio file-status flags (§8.11.2) immediately before re-exec so the new process snapshots the shell's original state. The host supplies the re-exec primitive through its process-exit owner; the engine never replaces the process itself. On Windows, where the running executable cannot replace itself, it MUST stage a versioned sibling and complete the rename after process exit or reboot; a documented close-process fallback is required. Both paths preserve existing permissions and ACLs. The deferred Windows replacement leaves a one-shot handoff receipt (§12.4); a receipt with a newer envelope version is not consumed or removed, and reading it fails with `UpdateNetworkError` carrying the store's upgrade remediation.

Updater operations MUST touch only the recorded executable (§17.7) and its recorded siblings. They MUST NOT alter a Lando 3 executable, Lando 3 state, or unrelated PATH entries. Permission failure MUST surface explicit manual elevation instructions; Lando MUST NOT invoke `sudo` or UAC silently.

Update telemetry, when enabled, records only outcome, versions, channel, and platform. It MUST NOT include paths, hostnames, or user identifiers.

### 17.7 Installation

There are exactly two install surfaces: a downloaded GitHub Release binary run with `meta:install`, and the POSIX or PowerShell installer attached to that release. Homebrew, scoop, winget, distro packages, and a Lando OCI image are outside this contract; adding one extends this section and the §17.8 workflow together. Which surfaces are live at any time is recorded in `ROADMAP.md`, not here.

The installed executable and npm bin name is `lando` (`lando.exe` on Windows). A destination that holds an executable without a matching Lando 4 install record, such as Lando 3's, is refused, never replaced. Changing the installed name is a public-surface change under §18. Binary assets are named `lando-<platform>` with `.exe` on Windows. Install, update, and uninstall MUST honor the Lando install record, reject foreign-owned destinations, preserve unrelated PATH entries, and leave Lando 3 binaries and state byte-for-byte untouched.

The compiled binary has no Bun, Node, or package-manager prerequisite. Runtime bundles and host helper binaries such as Mutagen remain verified on-demand downloads under Lando-owned data paths, not embedded main-binary assets. The in-container helper is the exception: it is embedded (§17.3). The library package assumes a consuming Bun runtime.

The two installers MUST be rendered for one release from the final bytes of all six binaries. Each script embeds the binary version, the exact release asset base URL, and the SHA-256 digest of each platform's asset that it supports. The script selects the host platform and downloads the corresponding binary into a temporary directory. It MUST verify the embedded digest before running the downloaded binary with `meta:install`, and MUST NOT read a channel manifest or require GPG or cosign. Full signed releases retain detached verification artifacts for the scripts. Dev prereleases MUST smoke-test the POSIX installer against the staged binaries through a local mirror with isolated roots and no setup, then attach both installers and link to their exact URLs in the release notes.

`meta:install` owns the local installation, including destination ownership and recording the installed build. It uses `--dir` when supplied, the recorded directory if present, or the Lando user-data bin directory. It prints the command that loads `lando shellenv` into the current shell and invites `lando setup`. The installer scripts may offer setup after a successful install, but unattended installation MUST NOT run setup by default.

`lando uninstall` MUST be confirmed, idempotent, and ownership-bounded; `--yes` changes confirmation only. Without `--purge` it deletes no provider objects. A data root with no `runtime/` tree, or with a `runtime/` tree that has no managed storage, has no managed runtime to spawn or prepare (§5.8.1). Purge MUST use each host provider's resolved engine API connection, not a host engine CLI. It MUST report and skip unreachable endpoints, sweep reachable endpoints sequentially, and treat an absent object as success. Undoing recorded host changes (§8, §10.8) runs after the running apps, managed runtime service, and provider runtime are gone (lingering must outlive the runtime) and before global state and the data root that holds the receipts.

On shared Docker and Podman engines, `--purge` MUST scope containers, networks, and volumes by the canonical data root's exact `dev.lando.data-root` label (§5.3.1) and verify structural ownership on inspection. It MUST remove containers before private networks and the root's endpoint-free shared bridge (§10.1). Through every provider it MUST recognize that bridge under the physical name a managed Windows machine gives it (§5.8.1), from any machine generation, because Podman on Windows can also answer on Docker's pipe and the machine may have been recreated since. The label and ownership checks stay the same. It MUST then re-inspect named volumes for the same generation before unforced removal. It MUST inspect images labeled for the canonical cache root's build store (§6.13.3), keep images in use or with foreign tags, and remove owned tags by name without force. It MUST also remove that store's temporary build base names (§5.3) from images without its label, keep those images, and leave them out of the image count. Retained or failed in-scope resources MUST stop purge before teardown or file deletion. Other installations' resources are outside scope and MUST NOT fail purge. Every uninstall result (dry run, refused, failed, and completed) and the resumable `report.json` MUST carry a top-level optional `engines` array with one entry per shared endpoint or private runtime purge inspected or touched: provider, endpoint, its `data-root` or `private-storage` scope, counts or the bounded skip/uninspect reason, and after execution the result action with full `removed`, `retained`, and `failed` lists. A dry run MUST omit `result`. Human output prints one row per engine and caps each displayed list at five names plus the remaining count; JSON keeps full lists.

Private managed storage that Lando created is Lando's by placement: on Linux the directories at `<userDataRoot>/runtime` and `<userDataRoot>/runtime/storage` when both are real directories, and on macOS and Windows a machine this root created and verified against the current machine. Shared engines and reused machines keep the data-root-scoped rules above. A dangling symbolic link at either Linux entry is not storage: purge proceeds and teardown unlinks it without following it. Any non-dangling symbolic link at either entry is relocated storage: `--purge --dry-run` reports a manual `running-apps` step with the refusal and its remediation, an executing `--purge` fails with `UninstallRelocatedStorageError` before the first destructive step, and `--keep-data` is unaffected. Purge MUST re-check placement with `lstat` immediately before the Linux reset and immediately before managed runtime service teardown. For Linux private storage, purge MUST remove all pods and containers and then verify both lists are empty before teardown deletes the storage; a removal failure with empty lists is success, and an unreadable or non-empty list fails closed. It MUST NOT delete networks or volumes individually or parse engine error text. The plan and dry run MUST disclose, for each private engine, the container, pod, volume, network, and image counts when the engine is inspectable, otherwise the reason it could not be counted; partial counts are not reported. A verified machine Lando created is removed without an in-VM reset or provider sweep, and a confirmed-stopped machine MUST NOT block the purge. On macOS and Windows, VM removal MUST require this root's created-by-Lando receipt and a matching live machine identity. Reused machines receive only a scoped sweep. The host-global systemd cgroups drop-in MUST NOT be removed without setup's host-change receipt for it (`provider-lando:delegate-cgroups`, §11), and then only under `--purge --undo provider-lando:delegate-cgroups` (or `--undo all`) while the file's SHA-256 still equals the digest the receipt recorded. Receipts live under the user data root and are user-owned, so they are not proof against the user: the guard is that Lando removes only a file whose content is exactly what it wrote, and only when the user asks. A drop-in without a receipt stays manual.

### 17.8 CI release workflow

GitHub Actions owns release automation. The generated release workflow runs shared validation once, fans compile/sign/notarize across targets, then reconverges for manifests, supply-chain artifacts, and publication.

| Channel | Tag | Policy |
|---|---|---|
| `stable` | `vX.Y.Z` | Public release; full pipeline |
| `next` | `vX.Y.Z-next.N` | GitHub prerelease; full pipeline |
| `dev` | `vX.Y.Z-dev.N` or `main` | Snapshot binaries; no npm publish |

A dev prerelease MUST take `N` from the `ci` run that built its binaries, and those binaries MUST report exactly that version. Dev builds then compare in the order they were built, which the downgrade refusal depends on.

The target matrix is the six §13.5 targets: `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `windows-x64`, and `windows-arm64`. The reference Linux runner is 4 vCPU and 16 GB RAM. Signing secrets are workflow-scoped; stable publication requires protected-environment approval. Runtime bundles publish independently as immutable `runtime-v*` assets in this repository, and binary releases MUST fail closed on placeholder, missing, mutable, or off-repository bundle pins.

Linux runtime bundles MUST be assembled natively, without emulation, in isolated container builds from digest-pinned base and toolchain images and a signed, fixed Ubuntu package snapshot; host compilers and APT state MUST NOT supply build inputs. Repository assembly MUST support Docker Engine with Buildx and, on Linux, an already-running Lando-managed runtime through its API without opening its storage. These assembly prerequisites MUST NOT become installation prerequisites for Lando, and no builder image is published. Identical inputs MUST produce byte-identical archives on either engine; nightly independently rebuilds both architectures with Docker Buildx and fails on any archive-byte difference. Snapshot index updates and package downloads use bounded retries without weakening signature or checksum verification. Pull-request bundle jobs follow CI tier selection and assemble only on cache misses. Cache keys MUST cover every staged build-context file's path and bytes, the target platform, and the repository build arguments, and the staged assembly code MUST exclude unrelated runtime modules so unrelated changes keep the key. Source-built components apply the repository patches pinned in the bundle source manifest's `sourcePatches` (§5.8.1): each patch file's SHA-256 and every touched file's pre- and post-patch SHA-256 are verified around a zero-fuzz apply, the patch files are staged into the build context so the cache key covers their bytes, and a patched Podman reports Build Origin `lando-runtime (patched)`. A changed patch set MUST come with a new runtime version; `scripts/patches/runtime-patch-sets.json` records each version's patch-set digest and `core/test/scripts/runtime-bundle-patch-sets.test.ts` enforces it on every pull request.

### 17.9 Acceptance criteria

The following augment §15.C and define binary-shipping acceptance. The ROADMAP assigns release milestones to this quality bar:

- `bun run release` produces a launchable local artifact with all credential-available signing steps.
- The full pipeline completes within 30 minutes for one platform and 60 minutes for the full matrix.
- Every binary has the §17.4 platform signature, CycloneDX SBOM, SLSA v1.0 provenance, and verifiable cosign signature.
- The stable update manifest is signed and verifiable by embedded trust roots.
- `next` self-update succeeds on macOS, Linux, and Windows; launch failure rolls back; permission failure never silently elevates.
- POSIX and PowerShell installers succeed on clean hosts, verify trust, install the Lando-owned name, and print a `lando shellenv` command that puts it on `PATH`.
- Install, update, uninstall, and shellenv leave hostile or valid Lando 3 binaries and state unchanged.
- A relocated binary reads bundled plugins, recipes, command metadata, schemas, its in-container helper executables, and its one OpenTUI native asset without build-tree or sidecar files.
- Each target's relocated PTY smoke loads exactly its matching OpenTUI native package; non-TTY, JSON, and level-`none` paths do not load it.
- The binary contains Mutagen client code and its manifest but no Mutagen executable; setup downloads verified helpers only when provider capabilities require them.
- The binary uses bytecode, statically declared bootstrap tiers, the single native dispatcher, and meets the §2.1 performance budgets and §13.6 TTY renderer process-exit overhead gate.
- A relocated binary loads a TypeScript Landofile that imports an installed package whose only entry point is declared in `exports`, with no build-tree or adjacent `node_modules` of its own. Run from a directory whose `package.json`, or an ancestor's, is malformed, the same binary exits 0 with empty stderr for a cold dispatch and a YAML Landofile load, and a working-directory `.env` or `bunfig.toml` preload takes no effect during an author-module load.
- External plugins load from contained package roots, may use Bun-supported ESM or TypeScript, resolve local dependencies, and fail in isolation with tagged errors.
- `bun run codegen:check` detects committed and newly untracked catalog drift while gitignored derived trees pass their consumer gates.
- Bundled plugin and recipe membership changes are generator-driven; built-in command metadata remains owned only by the native command registry.
