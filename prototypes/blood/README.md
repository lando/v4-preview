# Lando in Blood

This Linux x86-64 experiment builds one native executable. Use only trusted,
disposable fixtures. The executable can answer shell completion requests,
inspect layered YAML and run one bundled JavaScript greeting. It cannot run
Lando apps or contact providers. Keep the production CLI installed separately.

## Build

Use Bun 1.5.0, Git, Clang 16+ on PATH as `clang` with C headers and a linker,
Bash, curl, tar, coreutils, binutils (ar and readelf), cmp and Python 3. Tested on Debian 13 with Clang 19.
From a fresh repository checkout, run `bun run bootstrap`. For this experiment
you only need its install and codegen stages. If both succeed and it then
reports only a missing container helper, you can continue without a provider.

```bash
cd prototypes/blood
./setup.sh
./build.sh
./dist/lando-blood --help
./dist/lando-blood demo:greet Ada
./dist/lando-blood __internal:complete 1 bash 1 lando star
```

The demo prints `{"api":1,"message":"Hello, Ada!"}`. The last command should
offer `start`. For a two-layer example, stay in this directory.

```bash
app=$(mktemp -d)
printf 'name: demo\nservices:\n  web:\n    type: nginx\n    port: 80\n' > "$app/.lando.yml"
printf 'services:\n  web:\n    port: 8080\n' > "$app/.lando.local.yml"
./dist/lando-blood validate "$app"
```

Expect `OK layers=2 services=1` and the winning port at `.lando.local.yml:3:5`.
The CLI prints key paths and source locations. Exit 1 indicates a parse or
validation error. Exit 2 indicates unsupported syntax, usage or input failure.
A passing result does not certify that an app will work.

## What's implemented

* [Completion](completion/README.md) walks upwards for Landofile markers. It
  implements protocol 1 for selected command names, options and services.
  The build generates the default catalog from this checkout with Bun.
  Native requests never invoke Bun. To use cached tasks, a separate fixture
  adapter checks a Bun-created index and exports a projection with an
  independently supplied digest. An original index alone earns no compatibility
  credit. Neither the CLI nor Tab creates, repairs or refreshes the index.
* [Validation](validate/README.md) takes an explicit directory and checks
  name, service type and port fields in six ordered YAML layers. The
  comparison covers selected normalized outcomes and first-error locations.
  TypeScript, includes, general YAML, recipes and full schema validation
  remain outside this subset.
* [QuickJS](plugin/README.md) runs one reviewed, bundled greeting with a
  fixture-only API. The CLI supplies a single native service to the plugin.
  It receives no filesystem, process, network, provider or environment APIs.
  No app or external plugin code loads. There is no CPU deadline or process
  isolation. Names must contain 1–32 ASCII letters. Unknown demo commands
  and invalid names exit 2. This does not implement Lando's API 4.
* `--version` reports the **reference** stamp `4.0.0-dev+c16b33879`.
  `--help` documents this prototype. There is no production dispatch fallback.
  Do not install this under the name `lando`.

## Verify and measure

`./test.sh` builds the binary, runs Blood checks and tests, exercises the
native CLI, checks greeting success and refusals, and compares YAML fixtures
to the repository SDK. Native tests cover recovery after a thrown JS error
and an undersized output buffer. To include
real Bash completion and fresh/stale index comparisons, use a separate
compiled Lando from base `c16b33879e8ca98fe96f3db559b0d62e00a046ca`. Follow
the [source-matched build instructions](bench/README.md), including the
compile-only helper option. Verify that reference before running it.

```bash
./test.sh /absolute/path/to/core/dist/lando
./bench.sh /absolute/path/to/core/dist/lando EXPECTED_SHA256
```

Benchmarks also need a C compiler named `cc` and GNU time at `/usr/bin/time`
(or set `GNU_TIME` to its absolute path). The benchmark repeats the tests,
then runs the [independent comparison](bench/README.md) for `completion` and
`missing` with 50 samples, writing raw JSON to `dist/comparison.json`. Its
refresh, plugin discovery, merged config and plugin invocation contracts
are unsupported. The JSON separates the raw executable from the installed
total including all four mandatory license and notice files. Compressed
totals sum individual gzip-9 sizes. The only dynamic dependencies observed
were system libc and libm. No detached compiler, JS engine, JS file or Bun
runtime is needed to execute the CLI.

The separate 40-sample completion table includes projected fresh and stale
cases, version and different help outputs. It checks expected replies and
fixture snapshots outside timing. Projection setup is excluded. The SDK
test timing includes Bun and source imports.

`dist/fixtures.json` measures six-layer validation in the combined CLI
alone and compares the greeting to a compiled Bun host of the identical
trusted fixture. Each has a separate first run, three warmups, then 50
fresh processes with wall time and peak RSS. These are fixture contracts.
They cannot establish production parity or predict full release size.

## Dependencies

`setup.sh` verifies the Linux x86-64 Blood 0.0.26 archive and installs it
under `.local/blood` without modifying PATH. Set `BLOOD_ARCHIVE` to use
a local release archive. The script refuses to overwrite that directory.
Blood fetches YAML from [the same commit](https://github.com/anomalyco/blood/tree/5e39bf1df33b6f948a10ad29dc8060682bf0233d/pkg/yaml)
using the Git revision and BLAKE3 content pin in [package.lock](package.lock).
If this fetch is interrupted, rerun `./setup.sh`.
Setup also fetches [QuickJS](https://github.com/bellard/quickjs/tree/f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930).
[Preparation](plugin/prepare.sh) verifies the archive SHA-256 and compares
its MIT license on every build before compiling and linking the core.
Builds use the frozen lock. Keep `dist/licenses/` with the executable.
It includes MIT licenses for Blood, YAML and QuickJS, Unicode license and third-party
notices. No compiler, downloaded dependencies or executable is committed.
