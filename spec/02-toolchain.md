# Lando v4: Toolchain

> **Part 2 of 22** · [Index](./README.md)
> **Read next:** [03 Architecture](./03-architecture.md)

This part defines the technology stack and the architectural rules each component imposes.

**Version rule.** This spec names capability and architecture requirements. Actual internal dependency versions (Bun, TypeScript, Effect, OpenTUI, and other toolchain or framework packages) live in `.bun-version`, package manifests, pin manifests, and `bun.lock`, never in spec prose. External host and provider minimums (operating systems, Podman, Docker) remain normative here.

---

## 2. Toolchain

### 2.1 Bun

Bun is the runtime, package manager, test runner, bundler, binary packager, subprocess substrate, and primary file-IO layer.

**Required policies:**

- `bun.lock` is the lockfile. `package-lock.json` and `yarn.lock` are forbidden.
- Dependencies are installed with `bun install`; plugin install hooks invoke it through the private core Bun self-execution wrapper (§2.1, §8.2.4).
- Core tests use `bun test`. Vitest, Jest, and Mocha are forbidden in core; plugins may choose their own test framework.
- `Bun.spawn` is reserved for argv-precise execution through `ProcessRunner`, apart from the existing IPC-based interactive host-shell evaluator (§8.2.3). The Bun proxy and package-operation wrapper spawns through the injected runner and owns no `Bun.spawn` of its own. `node:child_process` is forbidden in core except behind a compatibility adapter.
- Shell-shaped work uses `ShellRunner`, running embedded Bun Shell through an embedded `bun exec` self-spawn via `ProcessRunner`. Core MUST NOT otherwise use `ProcessRunner` to invoke a shell or use `ShellRunner` to re-encode an argv call. Release and codegen scripts outside the runtime Layer built by `makeLandoRuntime` MAY use `Bun.$` directly (§17.1).
- `Bun.file` and `Bun.write` are the filesystem primitives. `node:fs` is allowed only inside the `FileSystem` adapter when Bun lacks equivalent behavior, and in dependency-light process-level code that must stay synchronous: the renderer's process-stdio guard, which runs in exit handlers (§8.11.2), and the level-`none` fast-path probes (§3.2).
- Lando's own `bun:ffi` calls are limited to libc process facts Bun does not expose: inherited signal disposition (§8.4.1) and stdio file-status flags (§8.11.2). They live in one dependency-light engine runtime module that loads the C library lazily, once per process, and degrades to the prior behavior when it cannot. Calling conventions differ per platform, so a change to that module MUST select the full CI platform matrix, and every POSIX platform build lane MUST round-trip the bindings natively (§13.6).
- Bun `fetch` is available only through `HttpClient`, the single host-side egress chokepoint for shipped Lando runtime and plugin network access (§10.3.1–§10.3.2). Package-manager work through the private Bun self-execution wrapper and standalone installers remain carve-outs. Repository-only maintenance scripts outside the shipped runtime MAY fetch upstream inputs directly on an explicit maintainer command or dedicated maintenance workflow; they MUST validate downloaded inputs and MUST NOT introduce network access into ordinary offline codegen (§17.2). Such a script MUST send a credential only to the origin it authenticates against, and MAY follow a redirect to another host only without credentials and only for content it checks against a digest that origin named. This exception does not apply to commands, plugins, or library runtime services. Build-container package-manager acquisition is §6.13.3, not this host path.
- TypeScript executes natively; the compiler is a type gate and declaration emitter, not a development build step. Repository tools that read TypeScript syntax use the compiler API package the manifests select, which MAY differ from the type-checking compiler.
- Core is ESM-only. Plugins may publish CommonJS through loader interop.

This spec states capability requirements for Bun, not a numeric version. The selected Bun MUST support stable `--bytecode` on every release target and the `BUN_BE_BUN` standalone-executable mode; the actual selection lives in `.bun-version`, the package manifests, and `bun.lock`, and a release that regresses either capability is not eligible.

**The current executable is itself Bun.** Compiled Lando is a standalone Bun executable (`Bun.isStandaloneExecutable`); source mode runs under Bun. Core package-manager and Bun proxy work MUST self-spawn `process.execPath` with `BUN_BE_BUN=1`, never search `PATH` for another Bun. The injected SDK `ProcessRunner` owns these children and noninteractive shell execution. A private engine seam prepares the exact request from one cwd/environment/`PWD` and runtime snapshot, with one scoped launcher. The private core Bun wrapper evaluates the parent-side recursion guard, forces child markers, and owns the redacted Bun lifecycle pair. Neither private helper is an SDK service, Layer, or plugin contribution (§3.4, §4.2). Runner overrides apply to proxy commands, plugin operations, initialization, and noninteractive shell commands/scripts, without a concrete-runner fallback. The interactive `app:shell` IPC evaluator remains a separate process owner (§8.2.3), not covered by that override. Recipe actions retain their action/path restrictions (§8.8.8). The compiled distribution requires no separate Bun installation. Bun proxy and package-manager commands require at least `minimal` bootstrap and MUST NOT enter the level-`none` fast path (§3.2).

The default binary uses `bun build --compile` with bytecode enabled. `--bytecode` is REQUIRED and is part of the cold-start budget. The compile matrix is `bun-linux-x64`, `bun-linux-arm64`, `bun-darwin-x64`, `bun-darwin-arm64`, `bun-windows-x64`, and `bun-windows-arm64`; every release ships all six. Release-shaped main binaries use the build wrapper required by §17.3; bare compilation is allowed only for helper binaries without OpenTUI.

One deliberate exception to Bun-only code: the in-container helper (§10.10.2, §17.3) is a small statically linked Go program. It runs inside arbitrary user images, where neither a Bun runtime nor a particular libc can be assumed, and a Bun-compiled executable needs glibc or a musl C++ runtime that many images lack. Go is never a host prerequisite: the toolchain is a pinned builder image, and the helper is built with Lando itself (`build:container-helper`); CI builds it once that way and hands it to every compile. Go code is limited to that helper, and its forwarded-environment policy is injected at link time from the TypeScript tables so the policy keeps one source.

Build-visible code and data MUST be statically imported or explicitly embedded. Bundled plugins are statically imported, external plugins load only from validated installed registries, and the native command-registry manifest is generated and embedded (§8.4.1, §17.2–§17.3). Asset ownership remains in §17.3.

**Performance commitments:**

| Command | Budget (cold) | Budget (hot) |
|---|---|---|
| `lando --version` / `lando version` | < 50 ms | < 30 ms |
| `lando shellenv` | < 50 ms | < 30 ms |
| `lando completion <shell>` and one shell completion reply (§8.4.3) | < 50 ms | < 30 ms |
| `lando recipes` | < 80 ms | < 50 ms |
| `lando list` with no apps | < 200 ms | < 100 ms |
| `lando <tooling-cmd>` against a running app | < 600 ms including provider exec | < 250 ms including provider exec |

| Signal | Budget (cold) | Applies to |
|---|---|---|
| First byte to stdout/stderr | < 50 ms | every command whose end-to-end budget exceeds 100 ms |
| First meaningful line | < 80 ms | every command at level ≥ `plugins` |
| Spinner or progress visible | within 100 ms of starting work expected to exceed 200 ms | renderers |
| Final completion line | within 50 ms of the last work step finishing | every renderer |

TTY renderers enforce the perceived-performance budget (§8.9). Non-TTY output is exempt from spinner/progress but MUST emit its first line within 80 ms when the end-to-end budget exceeds 100 ms. Level-`none` commands have no separate first-paint budget; the pre-dispatch fast-path shape (§3.2) MUST NOT construct an Effect runtime or import `@oclif/core`, while dispatcher-routed `none` commands build any runtime inside their own body.

Per-PR performance tests and the §13.4 merge gate enforce both budget tables.

Execution bookkeeping (§22.10) MUST preserve these budgets and provider request counts. Test both deterministic request counts and same-toolchain compiled timings; skipped live measurements do not establish support. The execution facade MUST stay out of the CLI cold import graph.

### 2.2 TypeScript

TypeScript uses `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `verbatimModuleSyntax`, `moduleResolution: "bundler"`, `module: "esnext"`, `target: "esnext"`, `lib: ["esnext"]`, `types: ["bun"]`, `isolatedModules`, and `skipLibCheck: true`. Every TypeScript project, including the documentation site, MUST list its ambient types explicitly, directly or through an inherited configuration. Library checking stays off because Bun's, Node's, and Effect's published declarations do not type-check together; the gate checks Lando's own sources. The selected TypeScript version MUST satisfy the selected Effect dependency's compatibility requirements; package manifests and the lockfile own the version selection. `exactOptionalPropertyTypes` is required for Effect Schema optional-property semantics.

Public types MUST be inferred from Effect Schema wherever a schema can own the contract; parallel public `interface` or `type` declarations are forbidden. Parameter and option types of `@lando/sdk/services` methods that are never persisted, emitted, or decoded MAY be plain TypeScript types; a schema owns such a shape once it crosses one of those boundaries. Internal types may use either. `@lando/sdk` exports schemas and their inferred types. Top-level exports SHOULD prefer one public symbol per file, barrels belong only at package boundaries, and side-effect imports are forbidden in core.

### 2.3 Native command dispatcher

The shipping CLI uses one native command registry and dispatcher shared by source and compiled entries (§8.4.1); no shipping core module imports `@oclif/core`, and `CommandFramework` remains replaceable (§4). OCLIF was the former default because its manifest, discovery, taxonomy, and hooks fit the intended surface, but that history does not authorize a second dispatch path; the legacy-named `src/cli/oclif/` tree contains native adapters and development tooling only (§15.D).

### 2.4 Effect

Every meaningful core operation returns `Effect.Effect<A, E, R>`.

- Services use `Context.Service` and are consumed through `yield* ServiceTag`; the older `Context.Tag()()` pattern is forbidden. Exactly three definition shapes apply:
  - SDK contract tags have no implementation: `export class X extends Context.Service<X, { ...inline shape... }>()("@lando/core/X") {}`. Public ids remain unchanged. A separate `XShape` interface is allowed only when the inline form reports TS2310/TS2506; the `services/index.ts` declare-class mirror MUST remain inline.
  - Package-private service classes carry `static readonly layer = Layer.effect(this, Effect.gen(...))`, construct values with `X.of({...})`, expose static `layer<Variant>` variants, and use `@lando/<package>/<Name>` ids.
  - Cross-package implementations of SDK contracts export `layer`, `layer<Variant>`, or `layer(options)`. Consumers use implementation-named namespaces, e.g. `import * as BunProcessRunner from "@lando/engine/services/process-runner"` and `BunProcessRunner.layer`. Layer names MUST NOT use `*Live` or `make*Live`.
- Reusable functions that only return `Effect.gen` MUST use `Effect.fn("<Owner>.<method>")` for public service methods, engine operations, provider/runtime calls, planner phases, network egress, managed-file transactions, command lifecycle stages, and MCP calls. `Effect.fnUntraced` covers schema helpers, per-frame renderer work, redaction, path math, and the tooling hot path. Combinators are extra builder arguments, never a trailing `.pipe`.
- CLI composition provides `References.TracerEnabled` as false unless tracing is requested; embedding hosts retain their own setting. Span attributes MUST pass through `RedactionService` before retention/export and MUST NOT carry raw secrets, environment values, or file contents. Secret-carrying values that reach logs or inspection MUST implement `Redactable`.
- Effect code MUST use `Clock` for current/elapsed milliseconds and `DateTime` for instants and formatting; native `Date` conversions belong only at host boundaries, preserving wire formats.
- Services are provided by `Layer`s. Resource-bearing services MUST use `Layer.effect`, which is scoped by construction, and cancellation MUST propagate to provider operations. `Effect.uninterruptible` is allowed only for narrowly bounded critical sections.
- Core selects one statically declared Layer composition per `BootstrapLevel` (§3.2, §17.2); runtime Layer composition belongs in the owning runtime modules, test helpers, and embedding-host opt-ins. Bundled plugin registration is generated separately.
- A service not always needed at its declared level MUST use `Layer.suspend`; always-required services MAY initialize eagerly. `Logger` and `Renderer` are lazy, with the level-`none` native output path below.
- Fiber-local state uses `Context.Reference` values bound with `Effect.provideService`; there is no `FiberRef`.
- Shells run effects with `Effect.runPromiseExit` (or `runPromiseExitWith`) and inspect the `Exit`, rendering its `Cause`; they never catch rejected promises.
- Errors are `Schema.TaggedError` values. `throw` is forbidden except inside adapter `Effect.try` boundaries, and in pure synchronous helpers that detect a violated program or schema-declaration invariant; such a throw is a defect, never a user-configuration failure.
- Trust-boundary data MUST be decoded by Effect Schema before business logic.
- Long-running output uses `Stream`; public core APIs MUST NOT expose plain async iterators.
- Concurrency uses Effect primitives. Manual concurrency control with `Promise.all` is forbidden. Bootstrap levels are sequential, but independent IO within a level MUST run concurrently; sequential work requires a data dependency.
- Telemetry and update checks MUST be fire-and-forget: failure MUST NOT change exit status, delay the completion line, or keep the process alive.

Top-level code reachable from `bin/lando.ts` has a roughly 50 µs synchronous-work budget and MUST perform no IO. Noncritical schemas MUST use `Schema.suspend`; service implementations MUST acquire work inside `Layer.effect` or `Layer.suspend`; service tags and tagged-error declarations MAY remain at module scope; runtime-built global catalogs are forbidden.

Effect Schema is the single contract language for Landofiles, manifests, service configuration, tooling, routes, healthchecks, environment surfaces, errors, and events. Canonical schemas live in `@lando/sdk`, are re-exported from `@lando/core/schema`, and generate inferred TypeScript types, JSON Schema, reference documentation, and plugin validators. Public schemas and fields MUST carry useful annotations; non-schema public exports MUST carry JSDoc/TSDoc.

The documentation site is authored in Astro Starlight Markdown/MDX. Schema ASTs generate schema reference and JSON Schema, TypeDoc or an equivalent extractor generates API reference, command metadata generates CLI reference, and tagged errors plus event schemas generate catalogs. `@effect/docgen` is not the primary documentation system.

Core logging flows through Effect logging and the active `Logger`/`Renderer`. Native level-`none` output uses the dependency-light renderer-owned stdio adapter; direct console or stdio writes outside the renderer owner are forbidden (§13.4).

### 2.5 Schema validation: Effect Schema

Effect Schema is the only schema library in core. Its Effect-native decode, tagged errors, classes, and bidirectional codecs are part of the runtime contract. `SchemaValidator` lets plugins use another library internally but does not replace core schemas (§4).

Schemas that decode authored input (Landofile, global config, plugin and recipe manifests, includes, lockfiles, and the app-plan and command caches) MUST declare optional properties with `Schema.optionalKey`. `Schema.optional` emits `anyOf [X, null]` into JSON Schema while the decoder rejects `null`, so an editor would accept what Lando rejects. Output-only schemas (errors, events, command results) may use `Schema.optional`.

**Compiled decoders.** The schema is the only contract; a decoder's execution strategy is an implementation detail that MUST NOT change verdicts, decoded values, or issue paths and messages. The CLI MAY install ahead-of-time compiled decoders for a fixed, explicitly listed set of hot-path schemas, and the compiled binary installs that set at CLI entry, before any command runs. Membership in the set is earned by end-to-end measurement against the §2.1 hot-path budgets on compiled binaries, not by in-process microbenchmarks, and a schema that does not pay for itself stays interpreted. The generated decoder module is a derived codegen output (§17.2, §12.5.1), never hand-edited and never a git source of truth; its install order and schema AST identity are the contract, so it MUST be regenerated whenever a listed schema or the Effect version changes, and the target list MUST NOT import from the generated module so the generator runs on a clean checkout. Library embedders keep the interpreter; `@lando/sdk` and `@lando/core` consumers never observe the compiled set. A parity gate decodes a shared corpus of valid and invalid inputs in interpreted and compiled processes and MUST require identical verdicts, values, and issues (§13.4).

### 2.6 Forbidden runtime dependencies

| Forbidden in core source | Required replacement or ownership |
|---|---|
| `axios`, `got`, `node-fetch` | `HttpClient`; direct Bun `fetch` remains adapter-only |
| `lodash`, `underscore`, `ramda` | Effect `Array`, `Record`, and `Match` |
| `dockerode`, `docker-modem`, any Docker-specific library | provider abstractions |
| `dockerfile-generator`, `mkcert`, `node-forge` | plugins |
| `js-yaml` | The shared `@lando/sdk/yaml` reader; the Lando 3 reader for translation (§7.3) |
| `inquirer`, `prompts` | `InteractionService` |
| `yargs`, `commander` | native command dispatcher and registry |
| `listr2` | `Renderer`; renderer plugins may use it internally |
| `chalk`, `kleur` | Bun ANSI color and terminal detection |
| `pacote`, `@npmcli/arborist` | the private Bun self-execution wrapper over `ProcessRunner` (`process.execPath` + `BUN_BE_BUN=1`) |
| `nanoid`, `uuid` | `crypto.randomUUID` |
| `slugify` | a small internal helper |
| `object-hash` | `Bun.hash` or `crypto.subtle.digest` |

Effect plus a small set of YAML/CA primitives are the only target runtime dependencies. No `@effect/*` package is a runtime dependency. `effect` is pinned to one exact version through the root workspace catalog (`workspaces.catalog.effect`), and every workspace declares it as `"effect": "catalog:"`; a build test rejects any other specifier. OCLIF is development-only. `@lando/sdk` is a runtime contract package, not a type-only package.

### 2.7 Package surface

`@lando/core` is one public ESM package containing the CLI, native dispatcher, runtime, schemas, and errors. A separate public runtime/CLI split is rejected (§16). Approved private seams include `@lando/paths`, `@lando/state-store`, `@lando/landofile`, `@lando/engine`, `@lando/redaction`, `@lando/http-client`, `@lando/managed-file`, `@lando/git`, `@lando/source-acquisition` (§12.8), and `@lando/scaffold` (§23.1); additional seams require package-DAG ownership and payment of the scanner-retirement ratchet. Private seams MUST NOT become a second public runtime, plugins MUST NOT depend on `@lando/core` or `@lando/engine`, and Effect-free pure seams are preferred where applicable.

| Subpath | Purpose |
|---|---|
| `@lando/core` | public library API (§16) |
| `@lando/core/schema` | Effect Schemas |
| `@lando/core/errors` | tagged error classes |
| `@lando/core/secrets` | canonical redactor re-export (§3.7) |
| `@lando/core/events` | `EventService` and payload schemas |
| `@lando/core/services` | service-tag re-exports |
| `@lando/core/paths` | Effect-free root and path resolution (§7.5.1) |
| `@lando/core/landofile` | canonical parser and serializer (§7.8.1) |
| `@lando/core/testing` | supported test wiring and fixtures |
| `@lando/core/cli` | programmatic native CLI invocation |
| `@lando/core/execution` | opt-in scoped execution facade on the retained runtime (§22); not a separate runtime or workflow language |
| `@lando/core/docs/components` | executable-guide runtime and AST helpers (§19.3) |
| `@lando/core/docs/redactions` | transcript redaction list (§19.6) |

The removed `./oclif` adapter is not public. The default entry MUST NOT pull a heavy CLI framework into its graph; `./cli` MUST NOT require `@oclif/core`; `./schema` MUST be tree-shakeable per schema; `./paths` MUST be Effect-free and OCLIF-free; `./landofile` MUST remain OCLIF-free and avoid the full runtime. `./testing` follows the compatibility contract in §16.8; its publication status is tracked in the ROADMAP. Docs entry points MUST be tree-shakeable and MUST NOT pull the Effect runtime or `@oclif/core`.

Every entry point ships its own declarations, uses type-only re-exports where appropriate, and is ESM-only. `bin/lando.ts` consumes `@lando/core/cli`; the compiled binary is one consumer, not a separate architecture (§16.4).

---
