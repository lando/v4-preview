# Static app planning

This Blood 0.0.26 package has no runtime dependencies on Bun, the TypeScript
workspace or a provider. Import the `app` package and use its pure functions
in-process. The JSON executable is a test driver for those same functions.

- `recipe(id, name, domain)` expands service configuration for 3 of 28 bundled
  recipes, `empty`, `toolbox` and `node-postgres`. The caller supplies the
  resolved app name and router domain. The other 25 recipes, options, variants,
  template assets and scaffold writes are outside this package's current scope.
- `plan(config, registry)` accepts an ordered, already decoded `Config` and
  explicit `Vec<ServiceType>`. Use `builtins()` for the six supported registry
  entries out of 73 in service-lando. These are raw image-backed `lando`,
  `postgres` (15–19, default 18) and `node:lts`, `node:22`, `node:24`,
  `node:26`. Bare Node inference and the other 66 entries are excluded.
  Unknown-type suggestions use only the supplied registry. A version entry
  with an empty artifact represents missing pin metadata. Authored images
  take precedence in this static registry. A readiness flag records whether
  the resolved type offers a probe.
- `select(plan, operation, requested)` returns service names in execution
  order. Selection checks the full graph, service names and elected primary
  even for caller-constructed plans. Handle `Issue` for invalid plans and
  `SelectionError` for unknown targets. Empty requests keep declaration order.
  Info filters in plan order, Restart uses request order, and Start
  and Rebuild include transitive dependencies. No provider actions occur.

Inputs are borrowed and the returned model owns its data. Treat this model
as an immutable projection. The config adapter must validate the app name,
expand expressions, preserve service order and reject unsupported fields.
Service names here are nonnumeric lowercase ASCII identifiers with digits,
dots, underscores or hyphens, up to 255 bytes. An empty primary denotes no
explicit choice. Empty image, shell and argv indicate absent fields.
Published ports, volumes and route hosts are carried through as declarations.
Listener ports are separate. The projection omits full environment, mount,
storage, route, probe and feature plans. It cannot yet drive provider apply.
There is no YAML or TypeScript loading, global admission, generated services,
parked or leftover state, build steps, stop selection or lifecycle execution.

## Verification

With Blood 0.0.26 and Clang on PATH, run from this directory.

```sh
blood --frozen build app.main --release -o /tmp/app-plan
echo '{"config":{"name":"demo"},"recipeId":"node-postgres","domain":"example.test","registry":null,"operation":"Rebuild","requested":["web"]}' | /tmp/app-plan
```

Supply an empty recipeId to plan config.services directly. A null registry
selects the builtins, while an empty array registers no types. Input is one
JSON request up to 1 MiB. Success writes the plan and selection to stdout.
Errors go to stderr with exit 1 for planning or selection and 2 for decoding
or I/O. This internal format projects validation fields and selection details,
omitting provider ID, source files, nested diagnostics and CLI rendering.

Run `./test.sh` in a checkout with the locked Bun dependencies installed
and `bun run codegen:node-releases` completed at the workspace root.
The test-only Bun oracle compares status and exact bytes on both streams
for synthetic requests, including all 64 subsets of six forward edges on
four services. It imports recipe sources, catalog metadata and engine
helpers, supplying a synthetic plan for dependency and selection checks.
The registry lookup, recipe projection, default image precedence and probe
presence are test adapter logic. These comparisons do not exercise the
complete TypeScript planner. Separate rejection cases check status and
output channels. Only Linux x86-64 has been exercised.
