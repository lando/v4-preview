# Static app planning

This standalone Blood 0.0.26 package has no runtime dependency on Bun or a
provider. It produces a validated service graph for target selection. No
service is started, command executed, secret resolved or certificate issued.

## Coverage

- `builtins()` returns all 73 service-lando registry IDs and their published
  version pins. **57** support a static plan projection, including PHP Apache
  and FPM, nginx, versioned Node, MySQL, MariaDB, PostgreSQL, Redis and Valkey.
  Raw `lando` requires an image. `static:nginx` resolves to the canonical
  `static` service type.
- **16** are metadata only. Their nonempty `ServiceType.adapter` identifies
  the missing adapter. Compose needs build translation, bare Node needs
  project inference, MinIO needs a compatible image, Adminer and
  phpMyAdmin need sibling discovery, Python needs generated environment
  jobs, and Varnish needs backend configuration. Planning refuses those
  entries even with an image override.
- `recipeIds()` lists all 28 recipes. `staticRecipeIds()` lists **11**
  default service configurations supported by `recipe(id, name, domain)` —
  empty, toolbox, node-postgres, astro, nextjs, sveltekit, eleventy, lamp,
  lemp, joomla and drupal. Service order follows the rendered Landofile,
  including database before web for node-postgres. The caller provides the
  resolved name and router domain. No options or overrides are accepted.
  The other **17** require additional adapters for expressions, dotenv,
  generated jobs, artifact builds, or framework settings and return
  `Unsupported`. Scaffold files and tooling are outside this interface.

## Integration

`plan(config, registry)` borrows an ordered, decoded `Config` and explicit
`Vec<ServiceType>`. A null registry in the JSON driver selects the builtins.
An empty vector registers no types. Typed `Settings` carry literal environment
pairs, PHP settings, backend names, mount targets and inert app step text.
Listener ports are independent of published ports. An nginx backend must
resolve to a PHP-FPM service and contributes a healthy dependency. Authored
dependencies override contributions before graph validation.

The config adapter still owns schema validation, app name validation,
expression expansion, declaration order and rejection of unsupported
fields. Supported service names are nonnumeric lowercase ASCII identifiers
with digits, dots, underscores or hyphens up to 255 bytes. Empty primary,
image, shell and argv indicate absence. Treat returned models as immutable.
A successful projection does not validate arbitrary plugin-specific options,
compose mounts, commands or image compatibility. It omits full environment,
storage, routing, build and probe plans. It cannot drive provider apply.

`select(plan, operation, requested)` verifies names, primary and the whole
dependency graph, including for directly constructed plans. Handle `Issue`
for invalid plans and `SelectionError` for unknown targets. Empty requests
keep declaration order. Info filters in plan order, Restart uses request
order, and Start and Rebuild include transitive dependencies. Parked and
leftover state, stop selection and lifecycle execution are outside this API.

## Verification and regeneration

With Blood 0.0.26 and Clang on PATH, run from this directory.

```sh
blood --frozen build app.main --release -o /tmp/app-plan
echo '{"config":{"name":"demo"},"recipeId":"lemp","domain":"example.test","registry":null,"operation":"Rebuild","requested":["web"]}' | /tmp/app-plan
```

Supply empty recipeId for config.services. The internal driver accepts one
JSON request up to 1 MiB, with exit 1 for planning or selection errors and
2 for decoding or I/O. Diagnostic projections omit source files, provider
IDs, nested errors and CLI rendering.

In a disposable checkout with locked Bun dependencies and workspace codegen
completed, run `./test.sh`. Only Linux x86-64 has been exercised.

- `generate.mjs` checks committed Blood data against the plugin registry,
  listener contracts, synthetic planner results and rendered recipe defaults.
  Run `bun generate.mjs --write` to refresh both generated files intentionally.
- `compare.mjs` checks exact bytes and status against helper projections,
  including all 64 forward-edge subsets on four services.
- `plans.mjs` compares the release executable with assembled TypeScript plans
  for each admitted ID, 14 additional pins, every admitted recipe and three
  mixed stacks. It checks primary, ordering, type ID, artifact, listener,
  effective probe presence and dependencies, plus recipe declarations,
  listener diagnostics and refusals. Codegen and tests share the reference
  fixture adapter. It supplies synthetic names, domains and directories,
  substitutes literal recipe options, disables TLS certificate requests and
  app/user plugins, and uses test provider capabilities.
