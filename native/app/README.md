# Static app planning

This standalone Blood 0.0.26 package validates service graphs for target
selection. It has no runtime dependency on Bun. A conclusive result covers
this projection only. No provider runs, commands execute, dotenv files load,
credentials resolve or certificates issue.

## Integration

- Pass the ordered JSON from successful `config.decode` to `fromStrict`.
  The caller owns schema and app name validation. Never pass unvalidated
  YAML, a fold, a partial projection, or a document with fields stripped.
  Supported root fields are name, primary and services. Service fields are
  type, image, argv command, port, normalized depends_on, string environment,
  framework, via, backend, webroot and boolean appMount. Unknown fields,
  duplicate JSON keys and unresolved expressions fail closed. The bridge
  suppresses private input in errors.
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
projection. Bare node requires project inference. Use a versioned Node ID
when the version is known. The other conditional cases include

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
- **10 preview only** — wordpress, bedrock, laravel, craft, drupal-cms,
  symfony, backdrop, node-api, mean and rails. These require credentials,
  connection or route expressions, dotenv or build user resolution.
- **5 refused** — django and fastapi need generated Python jobs,
  drupal-contrib and wordpress-plugin require site storage and launcher
  settings, and node-ts needs host environment bindings.

## Verification

With Blood 0.0.26 and Clang on PATH, run from this directory.

```sh
blood --frozen build app.main --release -o /tmp/app-inspect
echo '{"recipeId":"lemp"}' | /tmp/app-inspect
```

`app.main` reads one JSON request up to 1 MiB. A strict config returns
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
- `plans.mjs` compares compiled projections to assembled TypeScript plans
  using synthetic fixtures with TLS disabled, fixed route hostnames and
  test provider capabilities. Rendered options are passed unexpanded to
  the preview oracle. Literal settings and build text use the generator's
  option expansion helper. The registry and oracle share upstream sources.
- `strict.mjs` pipes a synthetic project through compiled config validation
  and app inspection and checks refusals and redaction.
