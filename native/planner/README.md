# Static app planning

This standalone Blood 0.0.26 package validates service graphs for target
selection. It has no runtime dependency on Bun. A conclusive result covers
this projection only. No provider runs, commands execute, dotenv files load,
credentials resolve or certificates issue.

## Integration

- `recipeCatalog()` returns the 28 bundled IDs in source order. Use
  `recipeMetadata(id)` for one description, status and requirements. Each
  requirement identifies a service, field and adapter. Neither API reads
  the current project or environment.
- The linked `fromStrict(content)` requires one canonical YAML layer.
  It calls `config.parse` and `config.decode` in memory before constructing
  desired state. The standalone build returns Unsupported for this API.
  Raw JSON projections, validation flags and folds cannot establish strict
  validation. This replaces the earlier JSON contract.
  Supported root fields are name, primary and services. Service fields are
  type, image, argv command, port, normalized depends_on, string environment,
  framework, via, backend, webroot and boolean appMount. Unknown fields,
  duplicate JSON keys and unresolved expressions fail closed. The bridge
  suppresses private input in errors. Relative webroots must stay within
  the app mount throughout traversal. This conservative subset can refuse
  paths that leave and re-enter the mount.
- For stock defaults use `fromRecipe(id, name, domain)` with resolved
  strings. Both paths return an opaque `Desired` with
  `targets(operation, requested)`. Neither accepts recipe overrides.
- `inspectRecipe(id)` returns a safe preview of pinned defaults on an empty
  project. It includes image references, readiness presence, listener,
  edges, framework, build step counts and mount kind, target and read-only
  flag. Deferred previews identify unresolved fields and adapters. They
  cannot be passed to target selection.
- Lower-level `plan(config, registry)` takes ordered normalized services and
  an explicit registry. Empty image, primary, shell and argv mean absent.
  Service names are lowercase ASCII identifiers up to 255 bytes including
  digits, dots, underscores or hyphens, with at least one non-digit.
  Keep raw config and plans private. They can contain environment values.
  The projection omits full storage, routing, builds, probes, generated
  contents and provider apply. It cannot verify arbitrary plugin settings,
  commands, mounts or image compatibility.

`select(plan, operation, requested)` validates the whole dependency graph,
service names and primary even for constructed plans. Handle `Issue` for
invalid plans and `SelectionError` for unknown targets. Empty requests keep
declaration order. Info filters in plan order, Restart uses request order,
and Start and Rebuild include transitive dependencies. Parked services,
leftovers, stop selection and lifecycle execution are outside this API.

## Coverage

`builtins()` lists 73 registry IDs. **72** have at least one tested static
projection without project observations. The 73rd, bare Node, requires
explicit project observations. Use a versioned Node ID when the version is
known. The other conditional cases include

- Explicit images for lando, compose and minio. Compose accepts argv only.
- Python 3.11 through 3.15 with appMount false. Other configurations need
  generated environment jobs. Tests cover none, django, fastapi and flask.
- Adminer with a PostgreSQL, MySQL or MariaDB sibling. phpMyAdmin adds
  sorted MySQL and MariaDB edges after authored dependencies.
- Varnish with a named backend and nginx with an optional PHP-FPM backend.
  Both contribute healthy dependencies before authored overrides.

`recipeIds()` lists all 28 bundled recipes.

- **13 selectable** via `staticRecipeIds()` and `recipe(id, name, domain)` —
  empty, toolbox, node-postgres, astro, nextjs, sveltekit, eleventy, lamp,
  lemp, joomla, drupal, hugo and jekyll. Build steps are inert text.
  Preview counts include only authored steps, omitting plugin-generated steps.
- **14 preview only** — wordpress, bedrock, laravel, craft, drupal-cms,
  symfony, backdrop, node-api, mean and rails. These require credentials,
  connection or route expressions, dotenv or build user resolution.
  The four additional previews below describe structural requirements.
  They never construct a Config, Plan or Desired.
  - Django and FastAPI append the generated python-env job after authored
    services. Its empty typeId represents an absent service type ID.
    The dependency requires successful completion. Mounts show a shared
    virtual environment target. The job command, build provenance, cache
    identities, sharing across consumers and execution remain unresolved.
  - Drupal Contrib and WordPress Plugin project the writable site volume
    and nested checkout bind in target depth order. Drupal also shows the
    browser service with a readiness probe. Neither preview allocates
    storage, validates launchers or resolves database bindings.
- **1 refused by default** — node-ts needs caller-supplied environment
  observations. An explicit profile allows a preview only.

## WordPress route inspection

`inspectWordPress(route)` projects the default service graph using one
caller-supplied HTTPS observation. Supply a canonical lowercase app slug (1–57
characters, single hyphens, excluding global and the global- and scratch-
prefixes) and a lowercase DNS suffix with a nonnumeric final label. The hostname must match
their concatenation ignoring ASCII case. The public port is required.
Port 443 is omitted from WP_HOME. Other valid ports remain explicit.

```json
{"recipeId":"wordpress","route":{"name":"demo","domain":"example.test","scheme":"https","hostname":"demo.example.test","port":8443}}
```

Only the service view is returned. A conclusive inspection covers that
projection alone. It gives no evidence of router state, publication,
tooling credentials or readiness. The default preview retains its route
requirement and the 13 selectable recipes are unchanged.

## Node observations

Both interfaces are pure and require two explicit observations. Set
`present` to false and `value` to an empty string only for confirmed absence.
Unknown or unreadable inputs must stay unresolved. Supplying a path does
not trigger file access. No service is selected for execution.

`inspectNodeTs(environment)` applies the bundled defaults only to absent
variables. Empty LOG_LEVEL stays empty. Versions must be exact bundled
Node channels. The preview exposes the image and service shape without
returning environment values. The old `emptyEnvironment: true` shorthand
means both observations are absent.

```json
{"recipeId":"node-ts","environment":{"LANDO_NODE_VERSION":{"present":true,"value":"24"},"LOG_LEVEL":{"present":false,"value":""}}}
```

`inferNode(facts)` accepts .nvmrc text and an already validated
engines.node string from the same package root. It returns only typeId,
artifact and a fixed source label. The caller owns observation and manifest
validation. There is no project discovery, package-manager detection, mount
resolution or registry override. Bare Node still refuses general planning.

```json
{"nodeFacts":{"nvmrc":{"present":true,"value":"v24.2.1"},"engine":{"present":true,"value":">=22 <26"}}}
```

The linked `fromStrictWithNode(content, project)` resolves bare Node for a
single shared root. Supply a `NodeProject` containing those same validated
`facts`, with `packageManagerAbsent` and `yarnRcAbsent` both confirmed true.
The observer must validate the manifest structure and enforce the 1 MiB
limit per project file before extracting facts. Confirm the absence of
`packageManager`, `devEngines.packageManager` and `.yarnrc.yml`.
Unknown observations, custom package roots and image overrides on bare Node
are outside this subset. The opaque result supports graph selection only.
The linked diagnostic accepts this input and emits only the service count
and status.

```json
{"yaml":"name: demo\nservices:\n  web:\n    type: node\n","nodeProject":{"packageManagerAbsent":true,"yarnRcAbsent":true,"facts":{"nvmrc":{"present":true,"value":"v24.1.2"},"engine":{"present":false,"value":""}}}}
```

Supported pins include major, minor, exact, LTS codename, lts/* and LTS
offsets. Engine predicates cover empty or wildcard, N, N.x, N.*, ^N,
>=N, <N and >=N <M with a single space. A compatible pin takes priority.
Without a pin the current LTS wins when compatible, otherwise the highest
supported matching major wins. Complex npm ranges, uncommon Unicode whitespace, ambiguous separators,
conflicts, templates and missing evidence return Unsupported. Reference
validation errors are intentionally collapsed to a redacted refusal.

## Verification

With Blood 0.0.26 and Clang on PATH, run from this directory.

```sh
blood --frozen build planner.main --release -o /tmp/app-inspect
echo '{"catalog":true}' | /tmp/app-inspect
echo '{"recipeId":"lemp"}' | /tmp/app-inspect
echo '{"recipeId":"node-ts","emptyEnvironment":true}' | /tmp/app-inspect
./build-linked.sh /tmp/app-linked
echo '{"yaml":"name: demo\nservices:\n  web:\n    type: node:24\n"}' | /tmp/app-linked
```

The linked build stages a disposable workspace, omits the config CLI and
directory reader, and replaces the standalone refusal in input.blood with
input.blood.in. The pure config dependency has no capabilities. The app
retains only Stdio. No root workspace changes are required.

`planner.main` reads one JSON request up to 1 MiB. A validated YAML request returns
only a conclusive flag and service count. A recipe ID returns the bundled
preview. Status 0 means conclusive, 1 means invalid plan and 2 means
deferred, unsupported or malformed. The former full-plan JSON driver is
now a test-only template in `fixture.blood.in`.

Run `./test.sh` in a disposable checkout with locked Bun dependencies,
workspace codegen and the sibling config package's locked dependencies
available. Only Linux x86-64 has been exercised.

- `bun generate.mjs` checks generated registry and recipe data. Add
  `--write` to refresh catalog.blood and recipes.blood.
- `compare.mjs` compares compiled helper results and errors, including
  every forward-edge subset on four services.
- `plans.mjs` and `metadata.mjs` run as compiled reference executables
  with isolated environments. The former compares compiled projections
  to assembled TypeScript plans
  using synthetic fixtures with TLS disabled, fixed route hostnames and
  test provider capabilities. Rendered options are passed unexpanded to
  the preview oracle. Literal settings and build text use the generator's
  option expansion helper. The registry and oracle share upstream sources.
- `metadata.mjs` checks all 28 descriptions and classifications, compares
  blockers by field, verifies generated Python job edges against the
  assembled planner and checks the empty-environment Node TS preview.
- `strict.mjs` compares linked and standalone refusals, tests redaction and
  checks webroot acceptance against assembled PHP and Apache plans.
- `node-env.mjs` and `node-facts.mjs` compare compiled programs using
  synthetic in-memory observations against the SDK expression evaluator
  and Node inference helper. They receive an empty process environment.

## Static network errors

The JSON lint command uses `networkFindings` for declaration and attachment
errors and `rejectedAttachment` for Compose fragment errors. The adapter
accepts one Compose service with a simple image, at most 16 declarations
and 16 unique list joins, or a single rejected attachment field.
It requires an unambiguous same-line source key for each finding. An undeclared
join in a block list has no such key and is refused. Renamed external
networks, other service settings and clean inputs
to this diagnostic subset remain unsupported. An empty finding list
does not prove validity, network availability or readiness.

From the bootstrapped reference checkout at
`48d4e918701ed311fcef13826167c09619fdc4f2`, run
`bun /path/to/native/app/network-guide.mjs REFERENCE_BINARY NATIVE_BINARY`.
The harness reads the guide AST including hidden steps and passes only
fixed lint arguments to the binaries. Four negative scenarios cover 19
invocations. The other two scenarios are excluded. Guide and synthetic
checks are separate from the official acceptance matrix.

## Inspecting authored model fields

Use `app:config --source merged --path runtime --format=json` to inspect
an old runtime declaration before schema validation. The reference removed
this field, including numeric 4. A merged result says nothing about validity.
The native inspection accepts only 3, 4 and the literal labels `v3`, `v4`,
`legacy`, `invalid` and `wrong`. It refuses resolved runtime records.

The same selector support covers a stock scalar `recipe` or an ID-only
`recipe.id` record, a literal `primary` pointing to a declared service, and
`services.NAME.type` for type-only services from the bundled registry.
Recipe inspection neither expands the recipe nor accepts it as resolved.
Resolved primary and type paths require conclusive schema decoding and
the existing literal service subset (`node:22` and `postgres`).

This extension requires an isolated canonical `.lando.yml` up to 16 KiB,
128 parser nodes including the merge root and 16 services. Whole-layer
privacy checks still apply. It grants no additional raw views, includes,
expressions, environment inspection or template execution.

Run `python3 native/test-model-views.py SOURCE REFERENCE_BINARY` after the
root build. Use the bootstrapped pinned source above with Bun on PATH.
This checks `config-views/inspect-invalid`.

## Comparing literal expressions across stages

For example, given a declared service named `web` and
`primary: "{{ 'web' }}"`, run these read-only commands in the app directory.

```sh
lando app:config --source raw --path primary --format=json
lando app:config --source merged --path primary --format=json
lando app:config --path primary --format=json
```

Raw reports each layer, omitting `document` where the key is absent. Merged
retains the authored expression. Resolved returns `web` only after the
service membership check and successful schema decoding.

This path accepts one selected scalar containing one unescaped single-quoted
string inside double braces, at most 96 printable ASCII bytes. It supports
`name`, `primary`, and `services.NAME.type`. A stock `recipe.id` can be
inspected in raw and merged form only. Services must declare just a type
(`node:22` or `postgres`) or just an image (`node:22` or `busybox`).
No variables, calls, interpolated text, settings or sibling expressions
are evaluated. The app directory contains only `.lando.yml` or a base
`.lando.base.yml` with declarations and a canonical primary-only layer.
Each layer is limited to 16 KiB. The path checks a 128-node budget before
the literal fold and admits at most 16 services.

Run `python3 native/test-literal-views.py SOURCE REFERENCE_BINARY` to compare
the six `config-views/compare-stages` invocations and the synthetic controls.
Together the two checks cover two of eleven scenarios. The remaining nine
cover environment and tooling selectors, portable YAML, config edits, four
secret and redaction scenarios, and two environment assignment cases.
No guide scripts or library actions are dispatched by these checks.

## Public scalar selectors and YAML

Both inspections above accept `get` or `--path` with JSON or YAML output.
For example, `lando app:config get 'services["api"].type' --source merged --format=yaml`
selects the same field as `--path services.api.type`. The envelope preserves
the submitted selector. A quoted key containing a dot is one key, and a map
key such as `["0"]` is distinct from a list index such as `[0]`. The shared
serializer preserves scalar types and distinguishes null from a missing value
where the authored view permits a missing path. Unknown model paths and
empty selectors are refused.

Run `python3 native/test-scalar-yaml.py SOURCE REFERENCE_BINARY` to compare
both formats and parse the YAML envelopes as YAML 1.1. Run
`python3 native/test-portable-boundaries.py SOURCE` for the read-only refusal
checks from the selector and portable YAML scenarios. They require environment
or tooling data, and the latter also requires writing a document back.
These checks do not attempt the write or count either scenario as supported.

## Read-only app summaries

Run `lando app:config --summary` with plain, unstyled text output. Use
`--source raw` for layer filenames in load order or `--source merged` for
authored metadata before schema decoding. The default resolved summary
requires conclusive decoding of the existing literal service subset.
A summary does not establish runtime readiness.

Raw shows basenames only. Merged and resolved show the app name, service
names in folded map order, and layer basenames. The preview shows up to
three names within 48 characters and counts the rest. Merged also shows
the ID of an ID-only bundled recipe record. As in the reference, a legacy
recipe string has no ID row. Resolved refuses recipe and runtime records.
A missing name or dangling primary prevents merged and resolved summaries.

Each recognized YAML layer must pass the public-field and redaction checks,
including overridden values. The subset allows literal names, primary,
type-only services from the registry and the limited recipe and runtime
forms above. Limits are 16 KiB per layer, 512 parser and fold nodes and
16 services per checked map. Selectors, machine formats, trust overrides,
verbose or traced output, includes, expressions, tooling and environment
data remain outside this summary path. Machine formats can carry complete
documents even with the reference summary flag, so this route refuses them.

Run `python3 native/test-app-summary.py --baseline REFERENCE_BINARY` after
the frozen build. These supplemental comparisons exercise the overview
documented in the config-views guide. They add no scenario credit.
