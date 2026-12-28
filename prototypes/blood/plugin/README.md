# One trusted JavaScript command in Blood

This Linux x64 experiment runs a bundled greeting in a fresh QuickJS VM per call.
It tests a redesigned interface. The production CLI, API 4 plugin loader, registry,
trust grants and MCP policies are untouched. Never use it to run third-party code.

## Build and run

Use Blood 0.0.26, Bun 1.5.0, Clang 19, Bash, curl, tar, ar, sha256sum, cmp and
readelf on PATH. The first build downloads a pinned source archive. Run from a trusted
checkout with a private build directory.

```sh
cd prototypes/blood/plugin
./build.sh
.build/plugin demo:greet Ada
```

The command writes one line to stdout and exits 0.

```json
{"api":1,"message":"Hello, Ada!"}
```

Try `.build/plugin other Ada` for a `CommandRefused` diagnostic. Wrong arity,
unknown commands and invalid names exit 2 before opening a VM. Invocation or
output errors exit 1. Diagnostics go to stderr. The build runs Blood check, tests,
lint, a release build and CLI success/refusal checks. The native tests exercise
a throwing handler, short output buffer and successful fresh registrations in
the same process.

## Interface and boundaries

- The only approved declaration is [manifest.json](manifest.json). Its v1 form
  is pinned literally except for outer whitespace, including an empty capability
  list. Changing it requires reviewing [contract.ts](contract.ts). No entry paths,
  grants or runtime discovery are supported. The build embeds only `greeting.js`.
- `plugin.invoke(command, name)` needs the `GreetingHost` service and returns a
  string or typed `PluginError`. Callers can route to the executable above. For
  native integration, link the same C bridge and QuickJS archive, declare the
  exact `lando_greet_v1` FFI symbol and provide the service at the root.
- The script is one expression evaluating to
  `register(host: Readonly<{api: 1}>, command: "demo:greet") => (name: string) => string`.
  Blood accepts 1–32 ASCII letters and checks the exact response grammar before
  emitting JSON. C borrows the input and output slices for one call and returns
  the written length or zero on failure. No JS handle crosses the C boundary.
- The host uses argv and stdio. The plugin receives no filesystem, network,
  process, environment, secret or provider APIs. QuickJS uses an 8 MiB heap
  limit. There is no CPU deadline in the CLI, process isolation or security
  parity claim. The benchmark's Bun VM runs trusted code with ambient Bun
  privileges. Neither VM is a security sandbox.

[QuickJS](https://github.com/bellard/quickjs/tree/f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930)
is MIT licensed. [prepare.sh](prepare.sh) checks the archive SHA-256 on every build,
compares [the license](QUICKJS-LICENSE) and statically links the core without
quickjs-libc or optional Temporal/Intl. Keep the license and Blood runtime
notices with any redistributed build. Dependencies and outputs stay in `.build/`.

The [combined CLI](../README.md) calls `plugin.run` under an explicit
`GreetingHost` binding. The standalone build creates its own temporary
program root because Blood rejects a dependency that supplies this service
from its own main. Both builds share the same bridge, input checks and JS.

## Compare fresh invocations

```sh
bun bench.ts > /tmp/greeting-results.json
```

Requires `cc` and executable temporary storage. The runner rebuilds both executables,
uses the same JS source and argv, verifies the full greeting with empty stderr,
and alternates order for three warmups and 50 samples per binary. The shared
[launcher](../bench/measure.c) records monotonic wall time through process exit
and wait4 peak RSS. JSON includes raw observations, nearest-rank p50/p95, ELF
digests, byte counts and gzip level 9 sizes. A zero RSS observation suppresses
that summary. Filesystem caches are warm. This measures launch, registration,
one invocation and teardown. It excludes package discovery, general SDK work,
warm dispatch, providers and the rest of Lando.

One historical standalone Debian 13 x86-64 KVM run (Xeon Platinum 8573C, four-CPU quota, Clang
19.1.7, QuickJS `-Os`, Blood `--release`, Bun `build --compile`) gave the
following results. Timing varies with host load.

| Fixture | Bytes | gzip-9 bytes | Wall ms p50 / p95 | Peak KiB p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| Blood + QuickJS | 901,720 | 438,941 | 2.14 / 4.08 | 1,624 / 1,736 |
| Bun | 161,147,408 | 78,983,843 | 6.48 / 12.64 | 14,248 / 14,252 |

The smaller artifact includes only the native fixture and embedded JS engine.
Bun ships a general runtime. The comparison cannot isolate language speed or
predict the size or latency of a full Lando binary.
