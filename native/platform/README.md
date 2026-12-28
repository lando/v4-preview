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

## Bounded process capture

`platform.capture(program, args, cwd, environment, timeout_ns)` replaces
`platform.run`. Supply a trusted absolute executable, literal argv without
argv[0], a resolved absolute directory, a complete vector of `KEY=VALUE`
strings and a positive timeout in nanoseconds. The caller prepares PWD,
removals and overrides. The child gets only the supplied environment, null
stdin and two captured pipes. The process service must allow native spawning.
There is no shell, interactive mode, live output or event publishing.

| Outcome | Caller receives |
| --- | --- |
| Exit including nonzero, or signal | `std.sys.Output` with original status and lossily decoded UTF-8 streams |
| Relative path or zero timeout | `std.sys.IoError` with kind `.Invalid` |
| Launch or I/O failure | `std.sys.IoError` with original kind and empty path |
| Deadline | `std.sys.IoError` with kind `.TimedOut` |
| More than 1,048,576 bytes on either pipe | `platform.CaptureOverflow`, neither stream returned |

Blood 0.0.26 [run_bytes](https://github.com/anomalyco/blood/blob/v0.0.26/std/sys/process/spawn.blood)
limits each stream during drain, before decoding. A positive budget enables
process group or Windows job cleanup on overflow and timeout. The aggregate
`truncated` flag cannot identify the offending stream when both buffers are
full. In that case `overflow_message(.Unknown)` uses “per-channel”. For
`.Stdout` and `.Stderr` the messages match `engine/src/services/private-capture.ts`.

This is a synchronous primitive for trusted direct children. The API has
no caller cancellation token. Switching to `spawn_io` would expose abort
but its sibling stream can buffer up to Blood's 128 MiB default. Detached
descendants, stdin forwarding, bat/cmd execution, redaction, SDK error
translation and arbitrary user commands remain outside this interface.

## Build and test

Run from the repository root with Python 3.12+, Clang 16+ and a working
host linker. The comparison test uses Node 24 to load the TypeScript oracle.
The installed probe uses none of Python, Node or Bun.

```sh
python3 native/platform/toolchain.py setup
python3 native/platform/test.py --repeat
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

### Reproducing installed size

`--repeat` builds the same probe twice in separate staging directories with
the same toolchain and cache. It compares each regular file's logical length
and reports SHA-256 equality separately. The total includes the binary and
all three notices. It excludes the build toolchain, caches and test sources.
Record the source commit, host, target, compiler version, linker and PATH
tool selection alongside results. An unrecorded ELF linker means no
identifying linker string was available via `readelf`.

For the original probe at `1db1c5318`, changing only PATH to expose Debian
LLD 19.1.7 alongside QEMU changed Linux x64 from 338,328 to 301,016 binary
bytes. Each variant reproduced its own hash twice. Keep the linker fixed
when comparing changes. These numbers describe the earlier probe only.

### Native Windows x64 validation

Use a disposable native x64 Windows runner with the prerequisites above.
Start PowerShell 7 in the x64 developer environment in a fresh LF checkout
containing spaces. Put the official ZIP in the checkout's parent directory.
Run these checks there from the repository root.

```powershell
$ErrorActionPreference = "Stop"
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw "Need native Windows" }
if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne "X64") { throw "Need x64 Windows" }
$zip = "..\blood-0.0.26-windows-x86_64.zip"
$pin = "99ce754484151e748bb0a02d67c5e2889c25ba56f1b1a805a28bc4d96d3f3cbb"
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $pin) { throw "Unexpected ZIP" }
py -3.12 native/platform/toolchain.py setup --archive $zip
if ($LASTEXITCODE) { throw "Setup failed" }
py -3.12 native/platform/test.py --repeat
if ($LASTEXITCODE) { throw "Probe failed" }
```

Record the exact commit and Windows runner version, executed `win32 x64`
case count, file sizes and hashes. The probe covers literal argv, spaces,
empty PWD, environment isolation, nonzero exit, timeout, byte thresholds
and failure diagnostics. Keep the target unverified until this run passes.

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
