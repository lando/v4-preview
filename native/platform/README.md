# Native platform package

Add `"platform"` as a member of the native Blood workspace and
`Dep { name: "platform", caps: [.Env, .Process] }` to a consumer.
Keep `platform/probe` out of the product workspace. The test driver builds
that consumer separately in a temporary directory containing spaces.

- `platform.host()` uses the compiled target and checks Linux WSL markers by
  presence. `normalize(name, wsl_marker)` and `join_for(host, parts)` are pure.
- `platform.defaults(host, platform.home())` returns the four platform roots
  from the Env service. This covers the default matrix in
  `paths/src/paths-platform.ts`. Override precedence, account-home expansion,
  containment and derived paths belong to higher layers.
- `platform.run(program, args, cwd, environment, timeout_ns)` takes a resolved
  cwd and an optional complete vector of `KEY=VALUE` strings. None inherits.
  Zero disables the timeout. It launches a binary directly with null stdin,
  returns Blood's captured text and exit or signal status even for nonzero
  exits, and fails with `std.sys.IoError` on launch failure or timeout.
  Callers must prepare PWD, removals and overrides. Windows batch files are
  outside this binary-only interface. Use only for trusted, bounded output.
  It does not implement streaming, private capture limits, interactive I/O,
  cancellation, redaction or SDK error mapping.

## Build and test

Run from the repository root with Python 3.12+, Clang 16+ and a working
host linker. The comparison test uses Node 24 to load the TypeScript oracle.
The installed probe uses none of Python, Node or Bun.

```sh
python3 native/platform/toolchain.py setup
python3 native/platform/test.py
python3 native/platform/test.py --cross
```

For offline setup add `--archive PATH` to setup. On Windows use native
x64 Python, e.g. `py -3.12`, with LLVM, lld-link, MSVC C++ Build Tools
and the Windows SDK. Use LF source checkouts. Setup checks the release
SHA-256 before unpacking, validates the compiler machine, version and three
notices and installs under `native/platform/.local/<host-id>`. It refuses
existing installations. The executable is `blood` or `bin/blood.exe`.

For an integrated workspace with the requested entry and dependencies already
available locally, invoke the build driver as follows. Substitute the actual
entry and a fresh output directory.

```sh
python3 native/platform/toolchain.py build --workspace native --entry lando.main --target linux-x64 --out /tmp/lando-stage
```

This runs a frozen offline release build with size optimization and generic
CPU selection. It checks the resulting machine and stages
`lando-<target>[.exe]` and `licenses/blood/`, reporting file bytes.
The integrating packager must add notices for other linked dependencies,
resources, signing and any final archives. Do not publish a probe as Lando.

## Target coverage

| Lando target | Blood 0.0.26 route | Probe validation on Linux x64 |
| --- | --- | --- |
| linux-x64 | Native Clang and glibc | Linked and executed |
| linux-arm64 | Native archive or Linux cross sysroot. Upstream release smoke uses QEMU | Cross-linked, QEMU roots smoke only |
| darwin-arm64 | Apple Silicon with Xcode tools, macOS 15.0 floor | Mach-O objects only |
| darwin-x64 | Cross from Apple Silicon, macOS 15.0 floor | Mach-O objects only |
| windows-x64 | Experimental native Windows ZIP | ZIP and PE machine checked, COFF objects only |
| windows-arm64 | Experimental cross from Windows x64 with ARM64 MSVC libraries | COFF objects only |

The [pinned release](https://github.com/anomalyco/blood/releases/tag/v0.0.26)
provides four host compilers. See the [target guide](https://github.com/anomalyco/blood/blob/v0.0.26/docs/targets.md)
and [Windows prerequisites](https://github.com/anomalyco/blood/blob/v0.0.26/docs/windows-bootstrap.md).
WSL runs count as Linux. Native ARM hardware, both Mac and both Windows
executions, release signatures, minimum OS/CPU checks and full product
compatibility remain unverified.

`--cross` emits IR and compiles every foreign shard with a multi-target
Clang. It requires no foreign SDK and performs no foreign linking.
To additionally link Linux ARM64, put `qemu-aarch64` on PATH, set
`QEMU_LD_PREFIX` to a Linux ARM64 sysroot and pass `--arm-cc /path/to/clang`
to the test driver. The wrapper must forward argv to Clang with
`--target=aarch64-unknown-linux-gnu`, the sysroot, matching GCC runtime
and a cross linker. The build driver accepts this wrapper via `BLOOD_CC`.
