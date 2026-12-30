---
title: Author an executable guide scenario
description: Write one validated guide scenario and know how its execution, public transcript, and scaffold README relate.
---

# Author an executable guide scenario

Write a guide scenario that runs as authored and shows the commands readers should use.
This page covers the MDX shape, how variables bind to display and execution,
and which outputs a scenario feeds. For the editorial rules that decide
whether a page reads well, read `.agents/skills/lando-write-docs/SKILL.md`
in your checkout. For CI job details, use the
[CI runbook](./ci.md#guide-e2e-smoke-subset).

## Run one guide

Install the [pinned Bun version](./repository.md#build-from-source), then prepare
the repository once from its root:

```sh
bun install --frozen-lockfile
bun run codegen
```

The example below uses the test provider and does not need a container runtime.
For real-provider e2e scenarios, complete the provider and helper setup in the
[source-build instructions](./repository.md#build-from-source).

Regenerate and run the scenarios of one existing guide:

```sh
bun run dev:guides recipes/django/README.mdx --once
```

Any guide path works in that slot: a recipe README under `recipes/<id>/`, or
a guide under `docs/guides/<area>/<id>.mdx`, where `<area>` is the directory
(`authoring`, `recipes`, and so on) and `<id>` is the frontmatter `id`. The
command accepts at most one guide path and the `--once` flag. Without
`--once` it watches guide and production sources and reruns affected
scenarios on change. Require both a zero exit and a positive test count. If
the path is misspelled, correct it rather than accepting an empty test run.

Before you push, run the structural and semantic lint:

```sh
bun run lint:guides
```

A guide under `docs/guides/**` also needs an index row; see
[coverage](#register-coverage).

## Link to a guide or recipe

From a guide under `docs/guides/`, link to another guide or a published recipe
page with a relative `.mdx` source path. For example, use
`../services/php.mdx` for a guide, or
`../../../recipes/lemp/README.mdx` for the LEMP recipe README. Calculate the
path from the source file's directory. Keep query parameters and fragments
on the end of the path.

The docs build's source-link resolver owns the mapping from source files to
published routes, including recipe README pages and authored slugs.
`bun run lint:guides` uses that same resolver to check page links; it rejects
route-style spellings and reports a missing guide or recipe MDX target.
The build's internal link check verifies the rendered destination and fragment.

A relative path to a tracked repository folder opens that folder on GitHub.
Keep that form when you mean source code, and label it as source. It does not
stand for a documentation page. Use an explicit README source path when you
mean the published recipe page.

## Write one complete scenario

Save this as `docs/guides/authoring/my-first-guide.mdx`. Every component
below is a real one, and the commands run against `provider: test`, which
models `init` and config inspection without starting containers.

~~~~mdx
---
id: my-first-guide
provider: test
timeout: 60000
tags: [docs, authoring]
---

# Create an app from the empty recipe

Create a Landofile with no services, then confirm what the recipe wrote.
`--yes` accepts the defaults for prompts that `--name` does not answer.

```sh
lando init --recipe empty --name=my-app --yes
```

<Guide>
  <Scenario id="reader-path" render>
    <Step name="scaffold">
      <Variable name="appName" value="my-first-guide-demo" display="my-app" />
      <Run command="lando init --recipe empty --name={{appName}} --yes" />
    </Step>
    <Step name="inspect">
      <Run command="lando app:config --format=json" />
      <Verify command="lando app:config --format=json" expect={{ stdout: { regex: "\"recipe\":\\s*\\{\\s*\"id\":\\s*\"empty\"" } }} />
      <Verify command="lando app:config --format=json" expect={{ stdout: { regex: "\"runtime\":\\s*4" } }} />
    </Step>
    <Step name="cleanup">
      <Cleanup />
    </Step>
  </Scenario>
</Guide>
~~~~

Then run it:

```sh
bun run dev:guides docs/guides/authoring/my-first-guide.mdx --once
```

What each part does:

- The shell fence above `<Guide>` is illustrative. It never runs. Inside a
  scenario, shell goes through `<Run>`; a raw fence there fails lint.
- `<Variable>` binds `appName` once. Execution uses `value`
  (`my-first-guide-demo`), which must be safe to create in an isolated
  temporary directory. Readers see `display` (`my-app`). Both are plain
  literals: a name, a path, or a masked credential, never a sentence.
- `<Run>` runs the command and shows it. `<Verify command>` reruns the
  command and asserts on its output. Assert `--format=json` output, not boxed
  table output, because the table wraps at terminal width.
- `<Cleanup />` marks a step to run once after the scenario's other steps, even
  on failure or interruption. Keep it in every scenario that creates an app.
  For `layer="e2e"`, put `lando destroy -y` in the same step. `--volumes`
  makes the default deletion explicit. Use `--purge` to remove snapshots too.
  The linter rejects `--keep-data` because retained volumes can block the next run.

  On Linux, the runner checks workspace ownership after cleanup, even with
  `KEEP_SCENARIO_DIRS=1`. It doesn't follow symlinks. If the check reports paths
  not owned by the host user, check the `user:` of the service that wrote them.
  See [Who owns your app files](../guides/services/file-ownership.mdx).
- Write `expect={{ ... }}` with literals, arrays, and plain objects only. The
  compiler evaluates the prop without running it, so a variable, a function
  call, or a template with `${}` fails the guide build. Either quote style works.

A scenario must exercise or assert product behavior. Keep prose outside the
scenario, and do not add a scenario solely to hold variables or setup.

### Override execution for one scenario

A scenario inherits the guide's timeout, platforms, and skip. Set a prop on
`<Scenario>` to change one of them for that scenario only.

- Set `timeout={300000}` on a slow scenario instead of raising the guide's
  timeout. The value is a positive whole number of milliseconds. A scenario
  without one uses the guide timeout, which defaults to `60000`.
- Set `platforms={["linux", "darwin"]}` to run only on the hosts you list.
  The accepted values are `darwin`, `linux`, `win32`, and `wsl`. A WSL host
  also matches `linux`. Use `platforms={[]}` to allow every host.
- To require a CPU architecture, add `-x64` or `-arm64` to a platform. For
  example, `platforms={["linux-x64"]}` fits a scenario whose image is published
  only for x86-64. On a Linux arm64 host its test is skipped, and the test name
  says why. A platform without a suffix matches both architectures. To see what
  another host would run, set `LANDO_GUIDE_SCENARIO_PLATFORM=linux-arm64` when
  you generate the guide tests with `bun run codegen:guide-scenarios`.
- Set `skip={{ reason: "Waiting for a provider fix", until: "Next release" }}`
  to skip the scenario's tests and omit its public transcript. `until` is
  optional. It notes when to revisit the skip and doesn't end it.
- On a `render={false}` default-layer scenario, `faults` injects an in-memory
  failure: `router.apply-routes` fails route publication,
  `provider.idle-when-stopped` makes the scenario provider report `idle` after
  a stop leaves no running container, refuse `list` while idle, and revive on
  `ensureReady` or a successful `apply`, and `provider.no-log-files` makes that
  provider unable to read log files inside containers. `provider.slow-app-mounts`
  makes the provider plan accelerated app mounts unless the service opts out.
  `layer="e2e"` scenarios reject `faults`.
- Use `projectUserMapping="userns-keep-id"` with `render={false}` to test
  project-user mapping with the in-memory provider. It pairs `keep-id` with
  `bindOwnership: "root-is-host-user"`. Without the prop, this provider doesn't
  map project users. Real providers choose their own mapping, so `layer="e2e"`
  rejects the prop.

For `platforms` and `skip`, a value set on a frontmatter `variants` cell wins
over the scenario prop. When neither sets one, the guide's top-level
frontmatter value applies.

### Where each component goes

The compiler checks placement and rejects anything out of place with the
guide path and line, so a misplaced component never silently drops out of
the test.

| Component | Direct parent |
| --- | --- |
| `<Guide>` | the page (one per guide) |
| `<Scenario>` | `<Guide>` |
| `<Step>`, `<Hidden>`, `<Skip>`, `<Tabs>` | `<Scenario>` |
| `<Tab>` | `<Tabs>` |
| `<Step>` | also `<Hidden>`, `<Skip>`, `<Tab>` |
| `<Run>`, `<Verify>`, `<Fetch>`, `<Cleanup>`, `<Variable>`, `<UseFixture>`, `<Inspect>`, `<Inline>` | `<Step>` |

Wrappers do not nest: no `<Hidden>` inside a `<Tab>`, no `<Tabs>` inside
`<Skip>`. Write each component as block MDX, not inside a prose paragraph.
A component inside a paragraph, such as `Run <Verify command="lando start" />
first.`, is text to MDX, not an action, and fails the same way. Markdown
prose between components inside a wrapper is fine.

### Request a URL with `<Fetch>`

Put `<Fetch>` inside a `<Step>` in a `layer="e2e"` scenario, after starting
the fixture app. Include a cleanup step that destroys the app.

```mdx
<Fetch url="{{route:appserver}}/https-check.php" expect={{ status: 200, body: { regex: "HTTPS=on" } }} />
```

| Field | What it does |
| --- | --- |
| `url` | Absolute HTTP(S) URL without credentials, or a URL beginning with `{{route:<service>}}`. The token reads the service's `routes` in `lando info --format=json`: the first assigned HTTPS route with `hostMatch: "exact"`, or the first such HTTP route if there is no HTTPS route. Wildcard pattern routes are skipped because they have no URL. Its URL retains the router's bound port and path prefix. To request a host that a wildcard route serves, name it after the service: `{{route:appserver:blog.my-app.lndo.site}}` keeps the same scheme, port, and prefix. Use an absolute URL to choose a different route. |
| `method` | `GET` by default, or `HEAD`. |
| `headers` | Optional request header names and string values. The request's `Host` comes from the URL. |
| `expect.status` | Required final response status, or a nonempty list of accepted statuses. |
| `expect.headers` | Optional map from response header names (case-insensitive) to matchers. A missing header is `null`. |
| `expect.body` | Optional matcher against the response body as text. |

The request connects directly to `127.0.0.1` at the URL's port without using
a proxy. HTTPS verifies the hostname and trusts the local CA from `lando setup`.
Redirects are not followed, so you can assert `302` and match `Location` in
the same step. The public transcript shows the request line without the query
or fragment, and the expected status. It does not publish headers, matchers,
or the response body. Do not put secrets in the URL path.

### What `expect` accepts

`<Verify>`'s `expect` and `<Fetch>`'s response header and body expectations use
the same matchers:

- A string, number, boolean, or `null` must equal the value exactly.
- An array must match an array of the same length, element by element.
- A plain object is partial: every key you list must match, and keys you
  leave out are ignored, so `{ stdout: { ... } }` says nothing about `stderr`.
- `{ regex: "..." }` tests the value as a string against the pattern.
- `{ schema: "AppPlan" }` checks that the value has the encoded (input) shape
  of a named public schema, such as the one on the
  [AppPlan schema reference](../reference/schemas/app-plan.mdx). This is a
  shape check only: it does not run the schema's transformations or the
  extra validation its decoder applies, so a value can pass this matcher and
  still be rejected when Lando decodes it. An unpublished name fails guide lint for
  command assertions and does not match at runtime for other targets.
- `{ anyOf: [...] }` passes when any listed matcher passes.
- `{ not: ... }` inverts one matcher.

Those are the only operators. `exact`, `allOf`, and `oneOf` are rejected,
and a partial object may not use any of those names as a key.

A `<Verify command>` compares an object with two string fields, `stdout` and
`stderr`. Match either or both, for example `expect={{ stdout: "ready" }}` or
`expect={{ not: { stderr: { regex: "error" } } }}`. Apply `regex` to a stream. A
stream schema checks the raw string without parsing JSON. Guide lint checks every
branch, including nested `not` and `anyOf`. It rejects unknown keys such as
`contains`, empty matcher objects, empty alternatives and invalid regex patterns.

## How a command runs

Write `command` exactly as a reader would type it into a POSIX shell such as
bash or zsh. The scenario runs the argument list that shell would produce,
without starting a shell:

- Single quotes keep everything literal, double quotes allow `\"`, `\\`,
  `\$`, and `` \` `` escapes, and a backslash outside quotes escapes the next
  character. `''` passes an empty argument.
- Anything a shell would interpret must be quoted: `|`, `&`, `;`, `<`, `>`,
  `(`, `)`, `$`, backticks, `*`, `?`, `[`, `{`, `}`, `!`, and a `~` or `#` at
  the start of a word. Write `--jq '.result | keys'`, not `--jq .result|keys`.
- A command a shell cannot read the same way fails `bun run lint:guides`
  with `guide.command.syntax` at the component's line. Interpolated values
  count: `--name '{{appName}}'` keeps a value with spaces in one argument.

When an attribute needs both quote characters, use a template literal:

```mdx
<Run command={`lando config set serviceDefaults.environment '{"TEAM":"platform"}'`} />
```

### Set environment variables for one command

Guide commands don't run through a shell, so use `env` instead of a leading
`NAME=value` to set variables for one `<Run command>` or `<Verify command>`:

```mdx
<Hidden reason="Doctor follows the context in DOCKER_CONFIG">
  <Step name="current-context">
    <UseFixture name="docker-context" />
    <Verify command="lando doctor --provider=docker --format=json" env={{ DOCKER_CONFIG: "./docker-context", DOCKER_HOST: "" }} />
  </Step>
</Hidden>
```

- `env` works only in a `<Hidden>` step or a `render={false}` scenario.
  Visible steps fail with `guide.env.visible` because readers who copy
  the command won't set those variables.
- Names are POSIX identifiers and values are string literals. An empty string
  sets the variable to empty, which most tools treat as unset.
- A value that starts with `./` or `../` resolves against the scenario
  directory, where `<UseFixture>` copies each fixture, even after a fixture or
  `lando init` moved the working directory. Other values pass through as written.
- The runner owns some names, and `env` can't set them (`guide.env.refused`):
  the Lando root variables and any `LANDO_CONFIG__` variable that moves a
  root, names starting with `LANDO_SCENARIO_`, `LANDO_TEST_`, or `LANDO_GUIDE_`,
  and `PATH`, `PATHEXT`, `SystemRoot`, `ComSpec`, and `WINDIR`. Names are
  compared without regard to case.
- Values stay out of the rendered page and public transcripts. Diagnostics
  name the variable without its value.

### What a default scenario runs

A scenario without `layer="e2e"` runs the real `lando` command in process
against an in-memory provider. `lando start`, `stop`, `restart`, `poweroff`,
and `destroy` take their real code paths: start plans the app and records
its applied plan, later commands read that record, and destroy removes it.
No container runs, so command output from inside a service is the test
provider's echo of the command, and routes go to an in-memory router.
Use `layer="e2e"` for anything that needs a real container.

Each in-process invocation receives an explicit working directory, environment,
buffered renderer IO, and exit-status sink. Scenarios have separate Lando data,
cache, configuration, and system-plugin roots, so global-app state stays within
one scenario. Fixture paths resolve from the repository root captured by the
harness. Commands never change the host process directory or replace its streams.
For a static-site fetch, use an e2e scenario with `<Cleanup />` and
`lando destroy -y`.

To test a host-only pipe dialogue from default-layer library code, call
`context.startCli(command, { stdin: "pipe" })`. Write the request, wait for its
response with `stdoutLine`, then call `closeInput` and await `result`. The
scenario scope reaps unfinished children.

The child uses a scrubbed environment and isolated Lando roots, but can still
access the host. It does not use the in-memory provider or contribute lifecycle
events. Use the compiled e2e runner for provider-backed dialogues.

`<Verify event="post-start" />` passes when the most recent CLI command in
the scenario published that event, so put it right after the command:

```mdx
<Run command="lando stop --format=json" />
<Verify event="pre-stop" />
<Verify event="post-stop" />
```

e2e commands run in a separate process and publish no events to the
scenario, so assert their output instead.

### Exercise every app install you teach

An app-install command in a prose shell fence must also run in a live
`layer="e2e"` scenario in `docs/guides/**`, `recipes/*/README.mdx`, or
`templates/*/README.mdx`. `bun run lint:guides` checks this across files with
`guide.install.e2e-coverage`. It checks `sh`, `bash`, `shell`, and `console`
fences outside `<Guide>`, including commands split with backslash continuations
or prefixed with a `$ ` prompt.

Coverage matches `lando create-project` and `lando composer create-project`
by package name, ignoring quotes, versions, and flags. A version written
inline as `vendor/package:^2` matches the same package as a separate `^2`
argument or no version at all. Each
`lando <name>-scaffold` command has its own coverage key. The covering scenario
must execute a matching `<Run command>` or `<Verify command>`; variables use
their execution `value`, and skipped steps do not count.

Add the e2e scenario with `<Cleanup />` and `lando destroy -y`, or replace the
untested install instructions with a link to a guide whose e2e scenario runs
that install. Before calling the guide verified, run the covering scenario
on the default `lando` provider (managed Podman). A passing lint run proves
coverage is declared; a passing live run proves the install works. Use the
[e2e scenario instructions](../guides/authoring/e2e-smoke-scenarios.mdx#where-it-runs)
to enable live execution and confirm the scenario passed rather than skipped.

### Run every container command you show

When you show `lando exec`, `lando ssh`, `lando logs`, or Landofile tooling
such as `lando composer` in a prose shell fence, run it in an e2e scenario
on the **same page**. The rule applies to a built-in under its command ID and
its alias, so both `lando app:exec` and `lando exec` are in scope. Any name
that isn't a built-in counts as tooling, except `lando help`.

Cover the command with a `<Run command>` or `<Verify command>` that has the
same command name and the same arguments in the same order. Quoting can differ
as long as the argv is the same, and variables match by their execution
`value`. A `<Hidden>` step counts. A skipped step or scenario doesn't. The
scenario is e2e when it sets `layer="e2e"` or inherits it from the guide's
`defaultLayer`.

`bun run lint:guides` checks `sh`, `bash`, `shell`, `console`, and `zsh` fences
outside `<Guide>`. The rule reads each command in a shell list separately and
ignores host pipes and redirects after it. It skips a command that has a
placeholder argument: a bare `...`, or an angle-bracket name like `<service>`
used as an argument, option value, or path segment.

If the fence can't run in CI, put `{/* lando-lint: not-e2e <reason> */}` directly
above it with only whitespace in between. The reason needs at least eight
characters. A waiver covers the whole fence. Remove it once the fence no
longer shows a container command, or lint reports it as stale.

`scripts/guides/container-command-baseline.json` lists the uncovered commands
lint still allows, and it only shrinks. `check:guide-drift` compares it with
the baseline at the comparison's merge base and rejects new entries. If you
move a guide, carry its entries to the new path once the old path is gone.
When you cover, waive, or remove a listed command, delete its entry or run
`bun run scripts/lint-guides.ts --prune-container-command-baseline`.

## How variables bind

One compiler validates the guide and resolves each scenario for each variant.
Execution, public transcripts, scaffold READMEs, and `lint:guides` all read
that same resolved result. Execution gets the `value` side of every binding;
the public transcript and the scaffold README get the same `display`
projection, so a guide that passes lint shows one consistent public command
in both and runs one consistent command underneath.

Bindings are collected for the whole scenario before any reference is
resolved, so a step may reference a variable declared in a later step.
Bindings are immutable: declaring the same name twice in one scenario is an
error, whether the duplicates are visible, hidden, or a mix. Declaring the
same name in two scenarios is fine, and so is declaring it in two `<Tab>`
blocks of one `<Tabs>` group, because only one tab is selected per variant.
The LAMP README does the first, binding `appName` separately in its
`reader-path` and `non-default-options` scenarios.

Only these props interpolate `{{name}}`:

| Component | Props |
| --- | --- |
| `<Run>` | `command` |
| `<Verify>` | `command`, `file` |
| `<Inspect>` | `file`, `json` |

The token is a simple identifier in double braces, with optional whitespace
around the name: `{{appName}}` and `{{ appName }}` both reference `appName`.
A spaced token whose name has no binding fails like any other unknown
reference. Execution substitutes `value`; the public command, path, or
summary substitutes `display`, falling back to `value` when no display is
set. An empty string is a valid bound value. A reference to a name with no binding is an error,
and so is a binding that nothing references.

Everything else stays literal: `<Run runtime="library" code>` and
`displayCode`, `<Inline>` code, matcher values, `Run.answers` strings, and shell
payloads. Tokens inside `Run.command` are substituted, including tokens in
`--answer` arguments. A dotted token such as `{{ app.name }}` in a Landofile
template or foreign syntax is not a guide binding and is left as written.

`{{capture:name}}` is a different token: it is resolved at run time from a
`capture` on an earlier `<Run>` in a test-only scenario, and only a `<Run>` or
`<Verify>` `command` may use it, as one whole argument after the command name.
The compiler rejects a capture token used before its capture, an unknown
capture, and a capture in a rendered scenario. See
[E2E smoke scenarios](../guides/authoring/e2e-smoke-scenarios.mdx) for the reader-facing rules.

Hidden steps can reference visible or hidden bindings. A visible component
cannot reference a binding declared only in a `<Hidden>` block, even when
that binding has a `display`, because a reader could not see where the value
came from. A `render={false}` scenario has no public components, so this
rule does not apply there.

Never put a real credential in `value`. The `display` prop masks what readers
see; it is not secret storage, and the MDX is committed source.

### Read a binding diagnostic

A failed binding names the guide path and line, the scenario and variant,
and a remediation. It never prints the bound values. Fix the declaration or
reference it points at, then rerun:

```sh
bun run dev:guides docs/guides/authoring/my-first-guide.mdx --once
```

## Order, modes, and skips

Steps execute in authored order, including steps inside a selected `<Tab>`.
Each scenario runs in one mode: CLI commands or `<Run runtime="library">`,
not both. An `e2e` scenario is CLI only. Different scenarios on one page may
use different modes, which is how the
[canonical fixture](../guides/recipes/canonical-public-transcript.mdx) pairs
a CLI walkthrough with a library example.

Steps inside `<Skip>` are not executed, and their variables and references
are not active. A variant whose execution is skipped still validates: its
bindings, references, and order are checked even when nothing runs.

## Where a scenario ends up

| Output | Produced by | Source of truth |
| --- | --- | --- |
| Generated test | `bun run codegen` (also `dev:guides`) | `test/scenarios/generated/guides/<guideId>/<scenarioId>.test.ts` |
| Public transcript | `bun run codegen` (also `dev:guides`) | `dist/transcripts/public/guides/<guideId>/<scenarioId>[.<variant>].json` |
| Internal transcript | scenario execution (`bun test`, `dev:guides`, e2e) | `dist/transcripts/guides/<guideId>/<scenarioId>.json` |
| Scaffold README | `bun run codegen:recipe-readmes` | `recipes/<id>/.scaffold/<cell>.md` |

Read the table with these limits in mind:

- A public transcript is a static inventory of the visible frames of a
  rendered scenario, generated from the compiled guide at codegen time.
  Hidden steps, `render={false}` scenarios, and fixture wiring are excluded.
  Skipped and test-only scenarios produce no public transcript. Its presence
  says the guide compiled, not that anything ran.
- Execution evidence is the internal transcript a scenario writes when it
  runs, or the passing generated test. E2e scenarios on a real provider
  capture real output there. When an e2e scenario fails, its transcript also
  has a `logs` frame with the last 500 log lines of each service in the app it
  was working in, taken before cleanup removes the containers. Reading them
  can take up to 10 seconds on top of the scenario's timeout.
- A scaffold README exists for every declared legal variant cell, including
  cells whose execution is skipped on the current host. The README shows the
  displayed commands in order, so a command appearing there is not proof it
  ran. Only an internal transcript or a test result is; the generated public
  inventory does not count either.
- The scaffold's cleanup section hoists the ordered fences from the cleanup
  step and merges only adjacent fences of the same language. That is a
  rendering choice; it does not change what executes.
- `lando init` copies the scaffold README into an app, where repository paths
  don't exist. Link from the recipe's `README.mdx` to a docs source file or a
  docs page, and the generator writes the published URL. It fails, naming the
  file and line, on a link it can't resolve. With `scaffoldStrip={false}` it
  copies your text as is, so use absolute URLs there.
- Use absolute URLs for images, including reference-style images. The generator
  rejects relative image paths.
- Generated tests and both transcript kinds are gitignored. Scaffold READMEs are
  committed, so regenerate them in the same change as the recipe README.

See [public transcripts](../guides/authoring/public-transcripts.mdx) for
the reader-facing description of the public artifact and
[e2e smoke scenarios](../guides/authoring/e2e-smoke-scenarios.mdx) for the
real-provider layer.

## Register a new fixture

A new directory under `docs/guides/<guide-id>/fixtures/<name>/` is checked
by the `guide-fixtures` test selection (four suites outside the local guide
scripts, also run by `guide-scenarios-linux-x64-runner` in CI). `lint:guides`,
`dev:guides`, `check:guide-coverage`, and `check:public-transcripts` don't run
them locally, so finish these steps from the repository root before you push:

1. Run the update command whenever you add or edit a fixture Landofile, or
   make any change that alters how a fixture loads, then commit the changed
   `landofile/test/fixtures/golden-corpus-digests.json`:

   ```sh
   UPDATE_GOLDEN=1 bun test landofile/test/pipeline/golden-corpus.test.ts
   ```

   The snapshot records one outcome per fixture: a digest for an app that
   loads, or the error tag for one that fails to load. Don't edit digests by
   hand. Without `UPDATE_GOLDEN=1`, the test fails and names every changed,
   added, and removed fixture along with this command.

2. If the fixture is deliberately invalid authoring input, put
   `# lando-lint: expect-invalid <reason>` on line 1 of its `.lando.yml`.
   `lint:guides` fails a marked fixture that decodes and an unmarked one that
   doesn't. Nothing else needs registering: the provenance test accepts a
   fixture that can't compose when it fails with the error tag step 1
   recorded, and the schema parity test reads the marker.

   If the full Landofile decodes but deliberately fails `lando app:config:lint`,
   use `# lando-lint: expect-invalid app:config:lint <rule>@<path>` instead.
   List each distinct error rule and dot-separated field path, separated by
   spaces. Use `@.` for a finding without a field path. The fixture must
   still pass schema checks, and the parity suite fails if its error rule
   or field path changes.

3. Run the `guide-fixtures` selection. Require exit status 0 and a positive
   test count.

   ```sh
   bun run test:selection guide-fixtures
   ```

## Derive a fixture from a recipe

When a guide starts from `lando init --recipe <id>`, keep the fixture's
`.lando.yml` derived from the bundled recipe instead of hand-copying init
output. Put a `recipe-fixture.yml` spec beside it in
`docs/guides/<guide-id>/fixtures/<name>/`:

```yaml
recipe: laravel
name: laravel-reverb
answers:
  worker: true
overlay:
  services:
    appserver:
      environment:
        APP_URL: "{{ services.appserver.url }}"
    worker:
      command: php artisan queue:listen
      depends_on: !override
        database:
          condition: service_healthy
```

`recipe` names a bundled recipe, `name` is the app name for init, and
`answers` maps option names to typed YAML values like the recipe's `--answer`
flags. Omit `answers` when it is empty. `overlay` is a partial Landofile
holding only the edits the guide tells readers to make after init; omit it
when the fixture needs no edits. The overlay follows Landofile layer semantics:
maps merge, scalars replace, and lists replace except schema-keyed lists. Use
`!override` to replace an inherited value and `!reset` to delete an inherited key.

Run `bun run codegen` after editing a spec or a bundled recipe, commit the
regenerated `.lando.yml`, then update the golden corpus and run the fixture
selection from [Register a new fixture](#register-a-new-fixture).
`codegen:check` catches edits to the generated `.lando.yml`. `<UseFixture>`
copies the Landofile but skips `recipe-fixture.yml`.

## Keep a code block and its fixture file identical

A scenario often copies a fixture file that holds the same text as a code
block readers save, such as a config file. Add
`fixture="<name>/<path-inside-fixture>"` to that block's opening fence, for
example `` ```ts fixture="demo/files/config.ts.txt" ``, and reference `demo`
with `<UseFixture name="demo" />` on the same page. `lint:guides` then fails
with `guide.fixture.snippet-drift` when the two differ, and with
`guide.fixture.snippet-missing` when the path doesn't resolve. It reads the
file from the directory `<UseFixture>` copies: the guide's own
`docs/guides/<guide-id>/fixtures/<name>/`, or `docs/guides/fixtures/<name>/`
when the guide has none. It compares exactly, ignoring one final newline in
the file and a `# lando-lint: expect-invalid` marker on its first line.

## Put a feature's tests in its home guide

Every feature has one home guide, and that guide owns every test that drives
Lando through its CLI or library API for the feature. That includes edge
cases and regressions the page never mentions. Readers see the steps that
teach the feature; the rest run where readers don't see them:

- A `<Hidden reason="...">` block adds steps to a reader scenario, such as
  an edge case of the flow the page shows. A hidden step must not change what
  the visible steps show: a reader who runs only the visible steps gets the
  result the page describes.
- A test-only scenario, `<Scenario render={false} reason="...">`, holds a
  flow the page doesn't teach, such as a regression for a reported bug or a
  failure path. It never renders and produces no public transcript.

The home is declared in
[`scripts/guides/home-guides.ts`](../../scripts/guides/home-guides.ts). Each
entry names a feature, its home guide, and the source paths or globs the
feature covers. A source path has one owner, and a feature has one guide. A
guide can be home to several features.

Before adding a row, find a scenario in the guide that exercises its sources:

- For a service type, a scenario plans or starts an app whose Landofile
  declares that `type`.
- For a command spec, a `<Run>` or `<Verify>` invokes the command. A `--help`
  run justifies the spec file only, not the operation behind it.
- For a helper file beside a service or command, a scenario asserts the
  behavior that file implements.

A guide that only mentions the feature in prose isn't its home. If no
scenario reaches a source, leave the source out and record why in the
comment at the top of the map. Sources that several guides share stay
unmapped too, because no single page owns them.

Other pages that teach the same feature link to its home guide instead of
repeating these tests. When you edit a guide, treat hidden steps and
test-only scenarios as tests, not as content to trim: deleting one removes
coverage.

Tests that call internal modules directly, such as a planner function or a
state-store transition, stay in the owning package's `test/` tree. Don't add
a compiled-CLI live suite that replays a flow a guide already proves.

### Write a test-only case in TypeScript

Keep declarative checks in MDX. For a check that needs code, put
`<stem>.cases.ts` beside `<stem>.mdx`. For recipe and template catalog guides, put the case in
`recipes/<id>/README.cases.ts` or `templates/<id>/README.cases.ts`. Cases produce internal transcripts only
and stay out of the published page and scaffold README.

To compare two version queries, create
`docs/guides/config/version-constraint.cases.ts`.

```ts
import { expect } from "bun:test";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "case-check",
    reason: "Confirm repeated version queries agree.",
    tags: ["version"],
    layer: "scenario",
    run: (context) => Effect.gen(function* () {
      const first = yield* context.runCli("version");
      const second = yield* context.runCli("version");
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toBe(second.stdout);
    }),
  },
];
```

Run the page and its companion together from the repository root.

```sh
bun run lint:guides
bun run dev:guides docs/guides/config/version-constraint.cases.ts --once
```

Either file selects the guide. Look for `version-constraint:case-check`.
A failure points to the assertion and prints the command to rerun that
case across its variants.

```sh
bun run docs:scenario version-constraint --scenario case-check
```

Add `--explain` to see the source location without running the case.

Use literal metadata so discovery can read the `cases` array without
executing your module. Each `id` must be unique across the page and its
cases. Include `tags`, a `reason` of at least eight characters and a
`layer`. Optional `platforms`, `timeout` (milliseconds) and `skip` follow
the MDX scenario rules.

The runner calls `run` once per variant with an isolated `ScenarioContext`.
Read axis values from `context.variant`, return an Effect and make at least
one assertion. Register cleanup in the scenario scope. Use `scenario` for
the in-process CLI. For the compiled CLI and a live provider, choose
`e2e` and [enable live runs](./ci.md#guide-e2e-smoke-subset).

## Register coverage

Add a `Shipped` row to [`docs/guides/INDEX.md`](../guides/INDEX.md) for each
guide under `docs/guides/**` and each bundled template README. In the
[template table](../guides/INDEX.md#bundled-template-guides), use the template's
own `templates/<id>/README.mdx` path. If the guide is a feature's
home, it also needs an entry in
[`scripts/guides/home-guides.ts`](../../scripts/guides/home-guides.ts):

```ts
{
  feature: "db-creds-apply",
  guide: "docs/guides/tooling/db-creds-apply.mdx",
  sources: ["plugins/sql/src/commands/creds-apply.ts"],
},
```

`feature` is a kebab-case id. `guide` is a page under `docs/guides/`, a recipe
README, or a template README. A bundled template guide lives at
`templates/<id>/README.mdx` and publishes at `/templates/<id>/`. Guide IDs must
be unique across all three locations. Each source is a repository path or a glob, and it
has to match a file git can see. Then run:

```sh
bun run check:guide-coverage
bun run check:public-transcripts
```

`check:guide-coverage` checks INDEX statuses and requires each `Shipped`
guide to exist. The map must be nonempty. Each feature appears once, each
source matches a Git-visible file, and no file has two owners. Every home
guide must parse and contain an MDX scenario or a TypeScript case. Recipe READMEs
can serve as home guides without an INDEX row.

### Keep the home guide current

`check:guide-drift` fails when a covered source changed and its home guide
didn't. These changes count as touching the guide:

- the guide's MDX file
- a file under `docs/guides/<guide-id>/fixtures/`, where `<guide-id>` is the
  `id` in the guide's frontmatter

A companion edit selects tests for its guide. It doesn't satisfy this drift
check. A renamed source is checked under both its
old and new path. If the map names the old path literally, update that row
in the same change, because a source that matches no file fails the gate.
A deleted or renamed-away path that several features' patterns still match
counts for every one of them, so each of their home guides has to change.

Run the gate before you push. It compares your working tree, including
uncommitted and untracked files, with the point where your branch left
`origin/main`:

```sh
git fetch origin main
bun run check:guide-drift
```

Pass `--base <ref>` to compare with another branch. A passing run names each
covered path, its feature, and the guide you touched, or says no covered
path changed. A failing run names the changed paths, the feature, and the
home guide to update. After you update the guide, run its scenarios:

```sh
bun run test:affected --run
```

### Record a skip when no guide change is needed

Some source changes don't alter anything a guide shows or tests, such as a
renamed local variable. Don't make a token guide edit. Add this line to the
pull request body, with a reason of at least 24 characters:

```text
Guide-Coverage-Skip: <why no guide change is needed>
```

CI reads the skip from the pull request body and nowhere else. A commit
message or a file in the repository doesn't count. To see what the gate
will do with your reason before you open the pull request, pass the same
line through `GUIDE_DRIFT_PR_BODY`:

```sh
GUIDE_DRIFT_PR_BODY='Guide-Coverage-Skip: <why no guide change is needed>' bun run check:guide-drift
```

One skip line exempts every feature in the change whose guide wasn't
touched. The output and the CI step summary list the reason and each
exempted feature, so a reviewer can see what it covered. A reason shorter
than 24 characters fails the gate. A skip never waives a problem in the map
itself or a new entry in the
[container command baseline](#run-every-container-command-you-show).
