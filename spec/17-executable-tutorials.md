# Lando v4: Executable Guides and Scenarios

> **Part 17 of 22** · [Index](./README.md)
> **Read next:** [18 The Global App](./18-global-app.md)

This part defines how MDX-authored user guides generate runnable scenarios without turning reader prose into test syntax.

---

## 19. Executable Guides and Scenarios

### 19.1 Mission

An executable guide is a prose-first MDX guide that defines Scenarios, the engine's runnable units. Readers receive clear Markdown, CI receives deterministic execution and assertions, and each feature's home guide keeps the feature's visible promises together with every test that guards the feature.

Components are the executable minority. Documentation MUST remain Markdown; component props are machine hints, not prose. Non-executed examples stay outside `<Scenario>`. A scenario MUST execute or assert behavior.

Executable components are allowed only in the guide discovery roots:

- `docs/guides/**/*.mdx`
- `recipes/<id>/README.mdx`
- `templates/<id>/README.mdx`

Explanation, reference, and blog content MUST NOT contain rendered executable scenarios. A page under the discovery roots whose `diataxis` is `reference` or `explanation` MAY still be a feature's home guide and hold test-only scenarios.

Each feature has exactly one home guide under the discovery roots. The home guide owns every test that drives Lando through its CLI or library API for that feature: the promises the page shows readers, plus edge cases and regressions whether or not the page mentions them. Tests readers do not see live in hidden steps, test-only scenarios, or case scenarios (§19.7). Tests that call internal modules directly, rather than going through the CLI or library API, belong in the owning workspace package's `test/` tree.

One checked-in home-guide map records each feature, its home guide, and the source paths or path patterns the feature covers. The map is normative: the coverage gate, the guide drift gate (§19.10), and affected selection (§19.12) MUST read ownership from it and from nothing else. A covered path MUST have exactly one owning feature, and a feature MUST name exactly one home guide; one guide MAY be home to several features. A mapped guide path MUST be canonical: repository-relative, `/` separators, with no `./` or `../` segment, doubled slash, or trailing slash. A mapped guide MUST lie under the discovery roots, MUST parse, and MUST contain at least one scenario, and a feature SHOULD be mapped only where a scenario in its home guide exercises the covered sources. Every covered path or pattern MUST match at least one Git-visible file. An empty map, or one that breaks any of these rules, MUST fail every gate that reads it; it is never treated as "nothing is covered".

### 19.2 Model and artifact

An executable guide has `GuideFrontmatter`, one top-level `<Guide>`, and one or more `<Scenario>` elements. The engine compiles scenarios, not pages.

`GuideFrontmatter` names `id`, `defaultLayer`, `provider`, `timeout`, `platforms`, `tags`, `skip`, `deprecated`, mutually exclusive `tabs` or `axes`, and per-cell `variants`. `id` is stable; layer selects `scenario` or `e2e`; scenario props MAY override inherited layer, timeout, platforms, and skip, and MAY add tags to the inherited set. `provider` and variant policy (`tabs`, `axes`, `variants`) are frontmatter-only: `provider` does not select the execution layer, and variant cells already refine platforms, tags, and skip. A `platforms` entry names an operating system and MAY add an architecture (`linux-x64`); without one it matches every architecture. WSL hosts also match `linux`.

`ScenarioProps` names the scenario `id`, visibility through `render`, required `reason` for test-only scenarios, a layer override, tags, platforms, timeout, and skip. `diataxis` remains independent editorial metadata; only `tutorial` and `how-to` MAY contain rendered executable scenarios.

| Term | Contract |
|---|---|
| Guide | Authored MDX rendered for users. |
| Scenario | One executable behavior flow, expanded once per variant. |
| Reader scenario | `render` is true; visible steps and public transcript frames MAY render. |
| Test-only scenario | `render={false}`; source-mapped tests run, but no public content is emitted. |
| Case scenario | A test-only scenario written in TypeScript against `ScenarioContext` in a case file beside its home guide (§19.7). |
| Variant | One resolved axes/platform/provider cell with its own test and transcript. |
| Step | Ordered unit within a scenario. |
| Fixture | Immutable input copied before mutation. Fixtures MAY hold executable project files, such as sample tests a documented command runs; scenario orchestration and assertions belong in the guide. |

### 19.3 Component vocabulary

Prop schemas live in `@lando/sdk/docs/components`; implementations and AST helpers live in `@lando/core/docs/components`. Every new component MUST have a published schema, deterministic generator behavior, and reader rendering where applicable.

| Component | Purpose |
|---|---|
| `<Guide>` | Root wrapper, guide metadata, and transcript scope. |
| `<Scenario>` | Declares one visible or test-only runnable flow per variant. |
| `<Step>` | Names an ordered, unique scenario step. |
| `<Run>` | Executes exactly one command, shell pipeline, tooling task, or runtime operation and MAY display it. |
| `<Verify>` | Applies declarative assertions to events, commands, files, tooling, runtime results, or tagged errors. |
| `<Fetch>` | Sends a real HTTP request and checks the response in an e2e scenario. |
| `<Inspect>` | Captures and optionally renders files, JSON, events, or output. |
| `<Variable>` | Binds an execution value and optional short display substitution; every variable MUST be interpolated. |
| `<Hidden>` | Runs steps readers do not see, such as setup or edge-case and regression assertions for the feature, and requires a reason. |
| `<Cleanup>` | Registers its step before scenario actions begin. On scope exit, registered cleanup steps are attempted once in reverse registration order, with their actions in authored order, on success, failure, interruption, or a scenario that runs out of time; a generated test stops its body before the test runner's deadline so cleanup can finish. The first SIGINT or SIGTERM requests that interruption; a second terminates as usual. It MAY render a collapsed reader block at its authored position. |
| `<Skip>` | Marks contained coverage skipped with a reason and optional expiry. |
| `<Inline>` | Injects justified TypeScript only when declarative components cannot express the assertion. |
| `<UseFixture>` | Copies an immutable named fixture into the scenario workspace. |
| `<Tabs>` | Selects content by a declared variant axis; nesting is forbidden. |
| `<Tab>` | Supplies content for one declared axis value. |

`MatcherSchema` is the assertion vocabulary for `<Verify>` and `<Inspect>`. A scalar (string, number, boolean, null) matches by deep equality. An array matches an array of the same length element by element. A plain object is a partial object matcher: every listed key MUST match, and unlisted keys are ignored. An object whose keys are all named operators is an operator object, and every operator in it MUST match, so `{ regex, not }` requires both; an object that mixes operator keys with other keys fails the generated test. The operators are: `regex` tests the stringified value against a pattern, `schema` names a schema from the canonical public schema registry in `@lando/sdk/schema` and validates that the value conforms to that schema's encoded (input) shape, equivalent to `Schema.is(Schema.toEncoded(codec))`; it MUST NOT be read as full decoder validation, because codec transformations and decoder-only refinements are not applied, so a value that matches MAY still be rejected by the canonical decoder, `anyOf` accepts when any listed matcher matches, and `not` negates one matcher. A `schema` name that is not registered does not match, so the verification fails when the generated test runs. The operator keys `exact`, `allOf`, and `oneOf` are reserved and rejected; partial objects MUST NOT use any reserved key. Other assertions require justified `<Inline>`.

`<Run command>` and `<Verify command>` accept an optional integer `expectExit`, defaulting to zero. Command verification MUST enforce that exit code before checking output matchers; `expectExit` is invalid on other verification targets. A negative lint report therefore uses explicit exit 1 in every format while retaining its report assertions, without a shell wrapper that hides the status.

A CLI `command` on `<Run>` or `<Verify>` is one POSIX shell command line, and it executes as the argument vector a POSIX shell would produce for it, without invoking a shell. Single quotes are literal; double quotes honor backslash escapes of `$`, backtick, `"`, `\`, and newline; an unquoted backslash escapes the next character and a backslash-newline is removed; a quoted empty string is an argument. Text a shell would interpret instead of passing through (command separators including an unquoted newline, operators, redirections, `$` and backtick substitution, globs, brace and history expansion, and a word-initial `~` or `#`) MUST be quoted or escaped, and a command MUST NOT be empty or begin with an unquoted, unescaped `NAME=value` environment assignment (quoted or escaped forms remain literal words). A command without exactly one such reading fails generation and lint with `guide.command.syntax` at the component's source line. The check applies after interpolation (§19.5) to both the execution and the display projection, and its diagnostic names the reason and offending character, never the command or a bound value. The compiler carries the parsed argument vector on the resolved execution projection, and every runner executes that vector.

`<Verify event>` matches the events published by the scenario's most recent foreground CLI invocation, whether a `<Run command>` or a `<Verify command>`. Child invocations do not publish lifecycle events to the scenario. A `<Verify event>` in an `e2e` scenario fails generation and lint with `guide.event.e2e`.

`<Fetch>` is valid only in a scenario whose effective layer is `e2e`; other layers fail generation and lint with `guide.fetch.requires-e2e`. The method is `GET` (default) or `HEAD`, with optional request headers. `expect.status` MUST be one integer from 200 to 599 or a nonempty list of such codes. `expect.headers` optionally applies `MatcherSchema` by case-insensitive response header name, and `expect.body` optionally matches the response body as text. Redirects MUST NOT be followed.

`<Hidden>` MUST NOT change the outcome of the visible steps: a reader who runs only the visible steps observes what the page shows. `<Inline>` MUST remain exceptional. `<Variable>` display values MUST be short substitutions, never explanatory sentences.

Component placement is fail-closed. `<Guide>` is a root-level element. `<Scenario>` is a direct child of `<Guide>`. `<Step>`, `<Hidden>`, `<Skip>`, and `<Tabs>` are direct children of `<Scenario>`; `<Tab>` is a direct child of `<Tabs>`; `<Hidden>`, `<Skip>`, and `<Tab>` contain only `<Step>`. Leaf actions (`<Run>`, `<Verify>`, `<Fetch>`, `<Cleanup>`, `<Variable>`, `<UseFixture>`, `<Inspect>`, `<Inline>`) are direct children of `<Step>`. Markdown prose MAY appear inside any wrapper. An executable component anywhere else, including a wrapper nested in another wrapper or an executable component written inline within a paragraph, MUST be rejected with its source path and line rather than silently ignored.

### 19.4 The ScenarioContext

Every generated scenario acquires an Effect `Scope` and one `ScenarioContext`. The context owns guide/scenario identity, resolved variant, isolated working directory, scenario or real runtime, the resolved variable bindings, CLI and shell invocation, background runs, lifecycle events, transcript writing, and fixture resolution.

The context is the execution-time view of one resolved scenario (§19.7). It receives bindings already validated and resolved for its scenario and variant; it MUST NOT re-interpolate, re-declare, or mutate them. Hidden and visible bindings are both available to execution; visibility only governs public output (§19.9).

`ScenarioContext` is stable across providers, layers, and variants, and is part of `@lando/core/testing` (§16.8). Scope finalization removes temporary state unless an explicit author/debug option preserves it.

For `<Fetch>`, the e2e context connects to `127.0.0.1` while preserving the URL authority. HTTPS verifies the peer using Lando's local `rootCA.pem` from `mkcert -CAROOT`, not ambient host trust. If the root is missing, the request fails and directs the author to `lando setup`.

The e2e scenario uses the roots supplied by its runner, whether caller-owned or temporary (§13.1). `LANDO_GUIDE_E2E=1` admits execution; an `[e2e]` name filter alone does not admit execution or allocate roots. Runner-owned retirement uses product `lando uninstall --purge` and verifies the endpoint before deleting the enclosing directory. It does not replace scenario `<Cleanup>`.

The default scenario layer dispatches the real CLI in process against the scenario's own in-memory provider registry, supplied to every provider-level runtime consumer. Each invocation MUST pass an explicit cwd, environment, renderer IO, exit-status sink, service substitutions, and event observer without patching process globals. A nested `lando` that host tooling runs resolves through `PATH` in source mode, not to the in-process CLI, so a scenario whose `:host` tooling or script calls `lando` MUST use the e2e layer, where the compiled CLI runs nested calls as itself (§8.2.4). Each in-process scenario MUST own separate Lando data, cache, configuration, and system-plugin roots, and fixture lookup MUST resolve from a captured repository root. Lifecycle commands take their real code paths: an apply persists the applied plan through the applied-state store that real providers use, later commands resolve applied state and teardown evidence from that record, and destroy removes it. Provider observation reports only containers the scenario created. Container execution, routing, and post-start URL scanning use in-memory test doubles. Every event an invocation publishes is recorded, redacted, on the context and on that invocation's result. The harness MUST NOT synthesize command results or events, including static-site fetches; assertions requiring real container output belong in an e2e scenario with cleanup and app destruction.

A scenario MAY use `ScenarioContext.startCli` to launch a CLI child with the foreground command's arguments, working directory, and Lando roots. The `e2e` layer runs the selected compiled binary with the runner environment minus embedded-Bun reentry controls. The default layer runs the source entry with isolated roots and allowlisted OS variables, excluding ambient provider endpoints and configuration. Isolated roots do not restrict host access. Default-layer dialogues MUST be host-only; provider-backed dialogues MUST use `e2e`. Children do not use the injected provider or contribute lifecycle events.

A child MAY keep writable stdin; otherwise stdin is closed at spawn. The handle writes and flushes input and can send EOF. The harness drains both output streams concurrently into bounded captures. Stdout-line waits are event-driven, bounded, and fail if stdout closes before a match. The repeatable result includes stdout, stderr, exit status, and the terminating signal when available. The owning `Scope` terminates and reaps unfinished children. Workspace-file readiness and delivery of one caller-selected signal (with a tagged refusal on unsupported platforms) remain outstanding (#2524).

Background runs are available to case scenarios (§19.7) on either layer and to library `<Run>` code on the default layer. No MDX component exposes a line dialogue.

### 19.5 Display vs. execute

Display and execution are bound by default. They MAY diverge only through explicit display props; inferred rewriting is forbidden. Variable interpolation is the preferred substitution mechanism: public output uses `display`, falling back to `value` when no display is set, and execution uses `value`.

`<Variable>` carries `name`, `value`, and optional `display`. An interpolation site is a simple identifier token in double braces, `{{name}}`, with optional whitespace permitted around the identifier (`{{ name }}` resolves the same binding); dots and expressions are not interpolation syntax. A whitespace-padded token whose identifier has no binding is an unresolved reference and MUST fail like any other. Only `Run.command`, `Verify.command`, `Verify.file`, `Inspect.file`, and `Inspect.json` interpolate guide bindings. Shell payloads, library `code` and `displayCode`, `<Inline>` code, matcher values, and recipe answers are opaque and stay literal; a dotted or foreign template token inside them is not a guide reference and MUST NOT be rewritten or diagnosed.

An empty string is a valid bound value. Display values MUST be short literals such as paths, names, or masked credentials, never explanatory prose; this is an authoring requirement enforced by review, not a subjective machine check. A `display` value masks what readers see and is not secret storage: raw credentials MUST NOT appear in `value` or `display` of committed MDX. Divergence between display and execution MUST be explicit through bindings or display props; the compiler imposes no count-based or percentage limit on it.

`<Fetch>` props do not interpolate guide variables. Its `url` MUST be an absolute HTTP(S) URL without credentials or begin with the separate `{{route:service}}` or `{{route:service:hostname}}` token, optionally followed by a path, query, or fragment. At execution the token reads the named service's `routes` from `lando info` JSON and selects an assigned route with `hostMatch: exact`, preferring HTTPS and otherwise taking the first such route. `active` is not required. Routes with `hostMatch: pattern` are skipped wherever they are listed, because a pattern has no URL. The `hostname` form selects the same exact route and then requests `hostname` on its scheme, port, and path prefix, which reaches a host only a pattern route serves. The request fails if the service has no assigned route with a concrete hostname.

### 19.6 Transcripts

Each scenario variant captures stdout, stderr, exit status, in-process lifecycle events, inspected artifacts, and cleanup status as a `Transcript` of `TranscriptFrame` values under `dist/transcripts/`. A background run contributes at most one run frame, including when reaped by its scope; visibility is captured at spawn. Stdin and terminating signals are not recorded in the frame. When a scenario on the e2e layer fails or runs out of time, the runner MUST record its app's recent service logs in the internal transcript before cleanup runs, and a failure to read them MUST NOT stop cleanup.

| Surface | Contract |
|---|---|
| Internal transcript | Contains sanitized recorded frames, including those from test-only scenarios; consumed by CI and diagnostics. Actions inside a hidden block may suppress recording entirely. |
| Public transcript | Generated statically from the resolved scenario at codegen time; contains only visible frames from rendered reader scenarios; consumed by docs and recipe README generation. Not execution evidence. |

A public `<Fetch>` frame renders only the request line (method and authored URL without query or fragment) and the expected HTTP status or statuses. It MUST NOT render headers or response content.

Transcripts are regenerated, gitignored, and never committed. Public output MUST NOT include hidden blocks, test-only scenarios, internal event traces, or fixtures. When public output is unavailable, the docs renderer MAY show the static command and an explicit uncaptured-output placeholder rather than fabricate output.

All frames use the canonical transcript redaction profile (§3.7): registered secrets and shell/Bun payloads are redacted; temporary paths, timestamps, container ids, ports, and route salts are normalized. The redaction vocabulary is published from `@lando/sdk/docs/redactions` and MUST match the §13 contract gate byte-for-byte.

### 19.7 Codegen contract

`scripts/build-guide-scenarios.ts` is the canonical §17.2 codegen entry. A transitional `build-doc-tests` alias MAY exist, but MUST delegate without changing semantics.

Inputs are the allowed MDX locations and the case files beside them. A case file is `<stem>.cases.ts` beside `<stem>.mdx` (for a recipe, `recipes/<id>/README.cases.ts`) and exports test-only case scenarios written against `ScenarioContext`. Each case scenario declares an id unique within its guide, a reason, tags, and a layer, and MAY declare platforms, timeout, and skip. Case scenarios compile with their guide's MDX scenarios under the guide's id, write internal transcripts only, and never produce public or scaffold output. Case files are typechecked even though the docs tree is outside the root TypeScript project graph. A test that needs code the component vocabulary cannot express belongs in a case file; declarative checks stay in MDX. Outputs are one gitignored TypeScript test per scenario variant plus a generated index under `test/scenarios/generated/`.

Generation MUST validate frontmatter and props, resolve variants, flatten the component tree, preserve visibility, and emit deterministic tests. Identical inputs MUST produce byte-identical outputs. Because outputs are uncommitted, the gate is successful generation, typecheck, and execution under the applicable §13.6 matrix. `bun run dev:guides` regenerates and runs affected scenarios during authoring.

One private build-time compiler owns guide semantics. It parses a guide into a validated AST and resolves each scenario once per selected variant into a resolved scenario: ordered steps, public steps, bindings, skips, selected tabs, and run mode. Test generation, public transcript emission (§19.6), scaffold README generation (§19.13), and semantic lint (§19.10) MUST consume that resolved scenario rather than re-parsing MDX or re-implementing interpolation, so one guide yields consistent, explicitly projected substitutions in every output: execution consumes `value`, and public transcripts and scaffold READMEs consume the same `display` projection (§19.5). Outputs differ only by that declared projection, never by independent parsing. Additional documentation adapters MUST preserve these semantics and SHOULD reuse the compiler rather than define independent binding or variant rules; adapter integration may be sequenced separately.

Bindings are collected for the whole scenario and selected variant before any reference is resolved, so a reference MAY precede its declaration in step order. Bindings are immutable within a scenario: a second declaration of the same name, visible or hidden, is an error. The same name MAY be declared independently in different scenarios and in mutually exclusive `<Tab>` blocks of one group, because only one is active per variant.

### 19.8 Source-location preservation

Generated tests MUST preserve source path, line range, scenario, variant, step, and fixture provenance. The scenario source-mapper reporter MUST rewrite the primary failure location to MDX or colocated case source while retaining the generated frame as secondary evidence. Reporter fixtures MUST cover mappings and prevent off-by-one drift.

### 19.9 Hidden, test-only, and fixture discipline

- `<Hidden>` supports only the current scenario.
- A hidden step MAY reference visible or hidden bindings. A visible component MUST NOT reference a binding declared only in a hidden step, even when that binding supplies a `display`, because public output would show a value whose declaration readers cannot see. A test-only scenario has no public components, so this rule does not apply inside it.
- A test-only scenario MUST declare `render={false}`, a reason, tags, and ownership metadata when available; it MUST execute or assert behavior.
- Variable-only or documentation-only scenarios are forbidden.
- Feature behavior the page does not document still belongs to the feature's home guide, as hidden steps, test-only scenarios, or case scenarios.
- Fixtures are immutable and copied before mutation; shared fixtures require explicit ownership.
- A fixture MAY derive its `.lando.yml` from a bundled recipe through a co-located `recipe-fixture.yml` spec holding `recipe`, `name`, and optional `answers` and `overlay`. Codegen MUST render the bundled recipe through the real init pipeline, merge the overlay with Landofile layer semantics, emit the sibling `.lando.yml`, and cover that generated path in the codegen drift check. `<UseFixture>` MUST NOT copy `recipe-fixture.yml` into the scenario workspace.
- Static fixture lookup MUST use exact names, searching `docs/guides/<guide-id>/fixtures/<name>` before `docs/guides/fixtures/<name>`. The first existing entry shadows later roots, even when it lacks a requested file. Selection, lint, snippets, and docs generation share this lookup rule; each caller's accepted filesystem objects and handling of missing or unusable entries remain unchanged.
- A fixture MUST NOT override the recipe or service configuration under test, including by disabling its routes, unless that override is itself the subject of the scenario.
- Each feature names one home guide. Other pages that teach the feature link to it instead of repeating its edge-case and regression tests.
- A standalone live suite MUST NOT replay a flow its home guide proves. Until a compiled-CLI suite moves into its home guide, it drives the scenario through `ScenarioContext` in e2e mode rather than its own spawning, environment scrubbing, and result-envelope parsing. A fixture that owns override roots MUST retire them through the shared retirement helper after the scenario; this is fixture teardown, not a second scenario harness (§13.1).
- Provider-unstable coverage SHOULD move to e2e/nightly rather than weakening a reader guide.

### 19.10 Lint and quality gates

`bun run lint:guides` is a merge gate and MUST enforce:

- `GuideFrontmatter`, scenario, component, matcher, transcript, tab, and variant schema validity.
- Component placement (§19.3): a misplaced, nested, or inline executable component fails with its source path and line.
- Allowed Diátaxis buckets and unique scenario/step ids.
- At least one reader scenario, unless every scenario on the page declares `render={false}`; that page's prose fences stay subject to the container-command coverage rule below.
- Required reasons, ownership metadata, and cleanup for every e2e scenario variant.
- Hidden and inline discipline.
- No raw shell fence inside a scenario; executable shell uses `<Run>` or justified `<Inline>`.
- Binding semantics from §19.5 and §19.7: every binding is referenced, every reference resolves, no name is declared twice in one scenario, and no visible component references a hidden-only binding. These are machine-enforced by the shared compiler; display literal quality remains an authoring requirement.
- Every scenario contains an action or assertion.
- Every case file sits beside an MDX guide, and no case scenario id collides with a scenario id in that guide.
- Every CLI command has exactly one POSIX shell-word reading, and no `e2e` scenario verifies an event (§19.3).
- Every app install shown in a prose shell fence runs in some `e2e` scenario, and every container command shown there (`exec`, `ssh`, `logs`, and Landofile tooling) runs with the same argv in an `e2e` scenario on the same page, unless a reasoned waiver comment sits directly above the fence. A command with a placeholder argument, such as `<id>` or a bare `...`, can't run as written and needs no matching argv. A committed baseline MAY list existing container-command gaps; it only shrinks, and the guide drift gate rejects new entries.
- Markdown remains the dominant reader surface.
- Event assertions reference the canonical event registry.
- Tabs do not nest and every tab or per-cell override resolves to a declared axis value.
- Fixture Landofiles without an expect-invalid marker pass native authoring validation. A reasoned expect-invalid marker appears on line 1 and is rejected if the fixture passes that validation. A marker whose reason begins with `app:config:lint ` is the exception: its full Landofile MUST pass native authoring validation and lists the `rule@path` pairs (`@.` for none) of the error findings `lando app:config:lint` reports for it. The fixture lint/plan parity suite fails when those findings change, and requires every other full fixture without a marker to lint clean and plan.

A binding diagnostic MUST name the guide source path and line, the scenario and resolved variant, and a remediation, and MAY name the related declaration line. It MUST NOT print bound values. Every failure includes a copy-pasteable rerun command (§19.12).

`bun run check:guide-coverage` is a merge gate. It MUST validate the home-guide map (§19.1) and the guide coverage index: every guide-table row names a valid status and a `docs/guides/**.mdx` path, a malformed guide-table row fails the gate, a `Shipped` row MUST name an existing guide while a `Planned` row MAY name a guide not written yet, and every home guide under `docs/guides/` MUST have an index row. A recipe README needs no index row, and the index's separate recipe README table is not validated by this gate.

`bun run check:guide-drift` is a merge gate on pull requests only: merge-queue (`merge_group`) and push-to-default-branch runs skip it, so a guide change lands with the pull request. It MUST fail when a covered path changed and neither its home guide nor one of that guide's fixture dependencies changed. The touch predicate shared with affected selection (§19.12) includes the guide's MDX, files under its local fixture directory (§19.9), and files under shared fixture directories named by `<UseFixture>` declarations when no local entry shadows the name. Hidden, skipped, and tabbed steps contribute declarations. Matching respects directory boundaries and deleted filenames. A case file does not count as a change to its guide until case files compile (§19.7). The gate obeys these rules:

- Changed paths are the difference from the merge base of the base and head to the head, with both sides of a rename included. Outside CI the head is the working tree: the net difference from the merge base to the files on disk, plus untracked files that are not ignored, against a default base of `origin/main`.
- A changed path that is absent from the Git-visible file list, such as a deleted or renamed-away file, can match several features' source patterns even though ownership validation sees no overlap. The gate MUST attribute that path to every matching feature, and each of their home guides MUST then change.
- The container-command baseline MUST be compared with the baseline at the merge base used to determine changed paths, so entries removed on the base branch after the branch point do not count as additions by the pull request. The comparison is aggregate over the whole file: an allowance may move with its page when that page is removed, but the total number of allowances never grows. An allowance MUST NOT transfer to a different command, even when the total entry count stays the same. An absent historical baseline is compared as an empty baseline; a failed historical read MUST fail the gate.
- The map, guides, fixtures, and current baseline are read from the checked-out tree; the base and head select changed paths and the historical baseline revision. CI uses the explicit base and head SHAs to select the merge base, even when checkout `HEAD` differs. Local runs use `HEAD` and the selected base ref.
- A skip is one `Guide-Coverage-Skip: <reason>` line in the pull request body, with a reason of at least 24 characters, and MUST NOT be read from any other source. More than one such line is ambiguous and MUST fail the gate, naming each line. A local run MAY supply the same text to preview the result. A valid skip exempts every covered feature whose home guide was not touched; a reason that is too short fails the gate.
- Map failures and baseline growth MUST fail the gate and MUST NOT be waived by a skip. They are reported before any skip status.
- Any failure to determine the comparison or the changed paths, including an unresolvable base or head, a missing merge base, or a failed lookup of the pull request body, MUST fail the gate. The gate MUST NOT report a pass or a skip when it could not determine what changed.
- Output MUST name the comparison, each touched feature with its changed paths and home guide, and, when a skip applies, its reason and exactly the features it exempted.

Schema round-trip, generated-test typecheck, source-mapper fixtures, public-transcript policy, and canonical redaction are cooperating merge gates (§13.2–§13.4).

### 19.11 Test layer position

Per-PR CI runs scenario-layer variants on the platforms the selected CI profile includes (§13.6), the `guide-fixtures` parity selection on Linux x64, and the e2e smoke subset on Linux x64 whenever guide scenarios run. On `pull_request` and `merge_group` runs, the Linux x64 e2e shards MUST also include Linux-eligible non-`@smoke` e2e variants from guides affected by the diff (§19.12), bounded so shards stay within their timeout budget: variants whose authored timeout exceeds 10 minutes (`600000` ms) or that require nightly-only host setup are deferred to nightly, and when more than 6 eligible extra variants are affected, all extra variants are deferred and only `@smoke` runs. Each deferral MUST surface as a warning annotation and in the job summary with its reason, without failing the job, so a green run never hides that a changed variant did not run. When any deferral comes from the timeout or count bound, the warning and summary MUST name how to request the optional live-guides run on a draft, which admits those variants and keeps nightly-only setup deferrals deferred. Unavailable comparison history MUST emit a warning and fall back to `@smoke` rather than failing the e2e shards, whereas non-git errors or missing generated files MUST fail closed with accurate remediation. Broad CI runs scenario-layer variants on every §13.5 compile target, including `windows-arm64`. Nightly CI runs all e2e variants on Linux x64 and Linux arm64 (§13.6). The weekly matrix runs e2e variants against every applicable provider (§13.6). A guide-scenario job MUST emit enough per-step output to distinguish a hang from slow progress before its timeout is tuned; a cap reached with no attributable step output is a defect in the job, not evidence for a longer cap.

Scenario variants SHOULD remain below 30 seconds p95 and e2e smoke below 5 minutes p95, excluding separately measured provider setup. These budgets are advisory until §13 perf coverage includes guide scenarios, at which point they become merge gates. Authors MUST constrain axis fan-out with platform and cell overrides rather than silently dropping cells.

### 19.12 Author commands

The author workflow MUST run a guide, scenario, variant, step, or fixture; preserve the workspace on request; update local transcript artifacts; explain the resolved scenario plan; and print source maps and resolved bindings in debug mode. Every failure MUST include a copy-pasteable rerun command.

Affected selection (`bun run test:affected`) MUST list home-guide scenarios apart from unit test files, with their own counts. A changed path selects a guide when the home-guide map covers it (§19.1), when it is a guide under the discovery roots, or when it touches a guide's fixture dependency (§19.10); a case file selects nothing until case files compile (§19.7). Shared fixture changes MUST select all consuming guides under the discovery roots, including guides absent from the home-guide map and recipe READMEs. For each selected guide the selector MUST list every scenario variant with its disposition on the host, using the same skip rules the generator applies (§19.7): will run, skipped with the rule and reason, or e2e not admitted. Each e2e variant MUST also show what per-PR CI does with it (§19.11): runs it, skips it by rule, or defers it to nightly with the reason, computed by the same admission policy CI uses. A skipped variant MUST NOT be reported as run. Running the selection MUST execute the selected guides through the author workflow above rather than a second runner. E2e variants MUST run only when the caller explicitly opts in through `LANDO_GUIDE_E2E=1`; the selector MUST NOT set it, and without it MUST print the command that runs them. A run that executes nothing MUST exit nonzero and say why. A run that executes anything MAY exit zero with variants that did not run, but it MUST always report every variant that did not run and the command that would run the unadmitted e2e ones. An invalid map MUST fail selection before any guide is listed or run, reporting every map diagnostic. A selected guide that cannot be read or parsed MUST be reported as a diagnostic naming its path, never as a crash.

### 19.13 Recipe README integration

`recipes/<id>/README.mdx` is the canonical recipe guide (§8.8.2). `templates/<id>/README.mdx` is the canonical guide of a bundled template (§23.3) and follows the same rules. `scripts/build-recipe-readmes.ts` generates one prose-only scaffold README per legal variant cell and selects the cell from resolved recipe answers.

Strip-and-flatten consumes the resolved scenario (§19.7). It MUST unwrap the guide and rendered reader scenario, keep authored scenario and step order including steps from the selected tab, turn steps into numbered headings, render displayed commands as fences, omit hidden and test-only content, substitute variable displays, flatten cleanup into a final section, resolve tabs to the selected cell, and include inspected public output only when captured. The cleanup section hoists the cleanup step's ordered fences and coalesces only adjacent fences of the same language; it does not change cleanup execution semantics. Output MUST contain no MDX JSX, imports, test-only content, or unresolved guide references; opaque foreign template syntax inside literal props is not a guide reference and is preserved. `scaffoldStrip={false}` MAY explicitly preserve MDX. Because init copies the output into an app, every link and image in it MUST use an absolute URL, except for fragment-only links. Generation resolves relative and site-root links to their published docs or repository URL and MUST fail, naming the source file and line, on one it cannot resolve or on any image without an absolute URL. Preserved MDX is not rewritten, so it fails on any relative or site-root link.

Fragment-only links stay on the current page.

A scaffold README MUST exist for every declared legal variant cell, including cells whose execution is skipped. `<Skip>` bodies are not executed and their bindings and references are not active, but an execution-skipped variant still validates. A static command in a scaffold README is not evidence that it ran; execution evidence comes only from captured execution data (the internal transcript, §19.6) and passing generated tests. The public transcript is a generated static inventory (§19.6) and is not execution evidence either, and skipped or test-only scenarios produce no public transcript.

### 19.14 Library-mode guides and scenarios

Embedding guides (§16) MAY target runtime operations and `App` handles instead of the binary. Rendered docs MUST show the corresponding host TypeScript. Command-shaped library operations MAY use `@lando/core/cli`; lifecycle guides SHOULD prefer `App` handles.

Each MDX scenario runs in exactly one mode: CLI or shell commands, or library `<Run runtime="library">`. Mixing modes within one scenario is an error, and an `e2e` MDX scenario is CLI only. CLI and library forms MAY coexist on one page as separate scenarios when the reader workflow needs both. Library `code` and `displayCode` are opaque to guide interpolation (§19.5). Case scenarios (§19.7) are TypeScript against `ScenarioContext` and are not bound by this mode rule; an `e2e` case scenario still reaches the product only through the compiled binary.

Library code on the default layer MAY drive the CLI through `ScenarioContext.runCli` or `ScenarioContext.startCli` (§19.4).

### 19.15 Acceptance criteria

The following augment §15.C and define executable-guide acceptance:

- Every executable guide and recipe README generates passing tests for every applicable variant or carries an explicit skip reason.
- Test-only scenarios remain absent from rendered docs and public transcripts while failures map to authored source.
- Guide lint, source mapping, component schemas, transcript redaction, and public transcript gates pass on every supported platform.
- Every e2e cleanup path is idempotent under a second invocation.
- Every scaffold README is prose-only and free of unresolved executable syntax.
- A multi-axis fixture generates and runs the full Cartesian product, and failures identify the scenario and variant map.

### 19.16 Tabbed variants

`tabs` is single-axis sugar and `axes` declares named multi-axis values; they are mutually exclusive. `TabAxis` and `TabAxisValue` name ordered values, labels, optional icons/defaults, and optional tag/platform/skip refinements. The variant set is the Cartesian product. For `platforms` and `skip`, precedence is guide-wide, then axis value, then scenario-local override, then cell override: a `variants` cell names one exact tab combination, so it outranks a scenario prop that spans every cell. `timeout` resolves scenario-local, then guide-wide, and tags accumulate from every level.

`<Tabs>` selects an axis and `<Tab>` selects a declared value. Multiple orthogonal tab groups are allowed; nesting is forbidden. Missing steps in a tab cell MUST be emitted as explicit skipped tests, not silently omitted, so coverage gaps remain visible.
