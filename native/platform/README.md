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
| Exit including nonzero, or signal | `std.sys.Output` with Blood exit status and lossily decoded UTF-8 streams |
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

[Run 52400736182](https://github.com/lando/v4-preview/actions/runs/52400736182)
at `88483a3effa78a68086e8f40c4344c0cc7c59d16` passed on native Windows
Server 2022 x64 with Blood 0.0.26 and Clang/LLD 19.1.5. It passed 78
compiled path/process cases, repeated the probe hash and passed the
integrated CLI checks below. The CLI measured 1,224,704 bytes, or
1,255,654 with three Blood notices. This evidence covers that build only.

The active `.github/workflows/blood-windows-x64.yml` runs on `blood`
in `lando/v4-preview`. Only changes to the workflow itself or the marker
`native/platform/ci/qualification-trigger` trigger a run. Once a candidate
passes the product gate, intentionally replace the marker with its commit
SHA in a marker-only commit on `blood`. Ordinary native changes skip this
job. Qualification creates no release and requests no token permissions.

The job checks out the triggering public SHA anonymously into a path with spaces and
uses an ephemeral Windows 2022 x64 runner. Its PowerShell entry point
selects the preinstalled MSVC developer environment, Windows SDK, native
Clang, lld-link and Node 24 for the duration of the step. It publishes
nothing.

The Windows installer checks the ZIP hash before extraction and restores
the K2 proof timestamps in ZIP order using the packaged .NET tick table.
Blood caps child working directories at 258 UTF-16 code units, even with
long paths enabled. Keep test roots short. Windows process exit codes
may map to a signal or an eight-bit value in Blood.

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
py -3.12 -X utf8 native/platform/test.py --repeat --product
if ($LASTEXITCODE) { throw "Qualification failed" }
```

Record the exact commit and Windows runner version, executed `win32 x64`
case count, file sizes and hashes. The probe covers literal argv, spaces,
empty PWD, environment isolation, nonzero exit, timeout, byte thresholds
and failure diagnostics.

### Integrated CLI checks

`--product` exports tracked HEAD, runs root configuration and normalizes
generated CLI, config, configcli and discovery sources to LF. It requires Git and
network access for two dependencies. The driver checks the root and
standalone config locks, both forms of the config manifest and the SDK
manifest against reviewed SHA-256 pins. Only the staged config and SDK
manifests and the root lock enter the temporary fetch workspace. It fetches
`pkg/yaml` and `pkg/tar` at `anomalyco/blood@5e39bf1df33b6f948a10ad29dc8060682bf0233d`
into an empty cache, checks the lock again, then verifies and builds the full
workspace frozen and offline. Dependency changes require explicit pin review.
Linux x64 builds also compile the pinned local QuickJS archive and install
its notices under `licenses/quickjs`. Other targets do not enable the worker.

The installed CLI runs in an empty synthetic home without inherited PATH.
Version, version help and the complete Bash response for `lando star`
must match byte-for-byte, including the description of `start`. Root help
and JSON version must report the native target (`win32-x64` and `win32`
on Windows x64). Linux results cannot qualify Windows.

Run `python3 native/platform/test_qualification.py` for portable fixture
checks. The synthetic archive and simulated label checks cannot establish
Windows compatibility.

### ARM64 qualification drafts

`ci/darwin-arm64.yml` and `ci/linux-arm64.yml` are inactive. Each has
empty permissions and one push path on `lando/v4-preview` branch `blood`.
After separate activation review, copying a workflow alone leaves it idle.
Change only its `native/platform/ci/<target>-trigger` marker in a later
push to request that target. The job anonymously fetches and tests the
triggering SHA. Marker contents never select code to execute.

The [standard hosted runner table](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#standard-github-hosted-runners-for-public-repositories)
and [image inventory](https://github.com/actions/runner-images#available-images)
list these routes. No ARM64 or Intel Mac native run has been recorded.

| Target | Native execution label | Build and evidence required |
| --- | --- | --- |
| Apple Silicon | `macos-15` | Native Xcode Clang. Check compiler and CLI Mach-O `minos` with `vtool`. This project sets 15.0, the [Blood default](https://github.com/anomalyco/blood/blob/v0.0.26/docs/blood-defaults.md#macos-version). |
| Linux ARM64 | `ubuntu-24.04-arm` | Native GNU/Linux Clang and glibc. Record host glibc and highest imported GLIBC version separately for compiler and CLI. |
| Intel Mac | `macos-15-intel` | Cross-build on Apple Silicon with the 15.0 target. Execute the verified x64 binaries on Intel hardware without Rosetta. |
| Windows ARM64 | `windows-11-arm` | Cross-build on Windows x64 with ARM64 MSVC libraries. Verify ARM64 PE and execute on ARM64 Windows without x64 emulation. |

The last two routes need a separate verified handoff between machines.
Blood 0.0.26 ships no host compilers for them. GitHub [plans to retire
both macOS 15 labels](https://github.com/actions/runner-images/issues/15456)
on November 29, 2027. A newer host cannot demonstrate minimum OS support.

The pinned ARM64 compiler binaries report macOS 15.0 and, on Linux,
`/lib/ld-linux-aarch64.so.1` with direct symbol versions through `GLIBC_2.27`.
The linked CLI and its libraries can require newer glibc. Test the oldest
supported image separately before promising a runtime minimum.

Both drafts check native runner and tool architecture, use the pinned
archives and notices in `toolchain.py`, run the repeated probe with the
cached Node 24 oracle, then perform the integrated checks above. Run
`python3 -B native/platform/ci/test_arm64.py` for simulated guard tests.

### Local cross-build handoff

`ci/handoff.py` operates on trusted local directories only. Use the same
clean checkout at both ends with Python 3.12+ for `Path.is_junction()`.
The driver checks repository-wide status and HEAD before and after each
operation. Staged, unstaged and nonignored untracked changes fail the
check. The probe and CLI build from a Git archive of the captured commit.
Run the builder on Apple Silicon for
`darwin-x64` or Windows x64 for `windows-arm64` using the pinned toolchain
and target SDK. For Windows select the ARM64 libraries in the x64 developer
environment. Give the builder a new output directory outside the checkout.

```text
python3 -I -B native/platform/ci/handoff.py build TARGET DIRECTORY
python3 -I -B native/platform/ci/handoff.py verify TARGET DIRECTORY --sha256 DIGEST
python3 -I -B native/platform/ci/handoff.py execute TARGET DIRECTORY --sha256 DIGEST
```

Obtain the digest independently from the trusted builder. It binds the
source commit, target, Blood version, probe and CLI paths, file sizes and
hashes, including both sets of notices. Verification checks executable
type and architecture and runs no supplied code. The digest is an
integrity check, not a signature or a guarantee that a binary is safe.
There is no upload, download of handoff files or hosted workflow here.

Execution requires native Intel macOS or native ARM64 Windows with
Python 3.12+ and native Node 24. It stages verified copies, restores
install modes and runs the path/process oracle and integrated smoke tests
without invoking Blood. Record the exact OS shown by the execution host.
The result covers only that OS build. A cross-build or successful
verification alone cannot qualify the target.

On a clean Linux x64 checkout with pinned Blood installed, GCC with static
libc, Clang, `ld64.lld`, `lld-link` and Node 24 on PATH, run
`python3 -B native/platform/ci/test_handoff.py`. It links synthetic
foreign fixtures without executing them and rehearses the full handoff
locally with native Linux binaries. The build fetches pinned YAML.

### Shared provider acceptance

| Scope | Required evidence | Status |
| --- | --- | --- |
| Windows provider transport | Exercise bounded read-only requests, cancellation, timeout and oversized replies against a private synthetic native Windows named-pipe peer. Exclude live daemons, endpoint changes, TCP and WSL. | Open. The Windows CLI/process run did not exercise provider transport. |

[Docker defaults to a named pipe on Windows](https://docs.docker.com/reference/cli/docker/#specify-daemon-host--h---host).
The [provider](../provider/README.md) currently excludes named pipes.
For a provider-enabled product, report staged executable and notice bytes,
required extra dependencies and base OS dependencies separately. The Linux
[footprint script](../provider/footprint.py) counts the loader and resolved
system files and misses later loads. Its total cannot measure added install
size by itself.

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
WSL runs count as Linux. The table describes Linux-hosted tests only.
See the separate Windows x64 run above. Release signatures, minimum OS/CPU
checks and full product compatibility remain unverified.

`--cross` emits IR and compiles every foreign shard with a multi-target
Clang. It requires no foreign SDK and performs no foreign linking.
To additionally link Linux ARM64, put `qemu-aarch64` on PATH, set
`QEMU_LD_PREFIX` to a Linux ARM64 sysroot and pass `--arm-cc /path/to/clang`
to the test driver. The wrapper must forward argv to Clang with
`--target=aarch64-unknown-linux-gnu`, the sysroot, matching GCC runtime
and a cross linker. The build driver accepts this wrapper via `BLOOD_CC`.

### Cross builds of the product on Linux x64

`cross.py` compiles the current product for the other five targets without
root and without a vendor SDK. It needs LLVM 19 or newer. Set
`LANDO_CROSS_LLVM` to its `bin` directory unless the tools are on PATH.

```sh
python3 -B native/platform/cross.py setup
python3 -B native/platform/cross.py check
python3 -B native/platform/cross.py build windows-x64
```

`setup` downloads hash-pinned Ubuntu ARM64 packages, a static QEMU and Zig
into `native/.local/cross`. `check` compiles every C source for all five
targets and takes about a minute. `test.sh` runs it once `setup` has been
done. `build` links `lando.main` and takes several minutes per target, so
run it by hand before a release or after a change to platform code.

The macOS headers and `libSystem.tbd` come from Zig, not from Xcode. The
Windows headers and import libraries are mingw-w64 UCRT, not the Microsoft
SDK, so `_MSC_VER` branches are not compiled. A successful build shows that
a target compiles and links. Run the qualification workflows for evidence
that it works there.

### Local packaged terminal report

From a clean, trusted checkout with the pinned native compiler and an
already populated YAML package cache, run from the repository root:

```sh
python3 -I -B native/platform/ci/terminal.py "$(git rev-parse HEAD)" "$BLOOD_PKG_CACHE"
```

Use only a reviewed local source commit. The script executes that commit's
configure and help tests. It builds offline and prints the report on the last
line. The report binds the source and harness revisions to per-file sizes and
hashes plus per-case stdout hashes. It records the build target. Record the
runner architecture and linker alongside it before comparing reports.
It reuses the root PTY matrix, checks wrapping, explicit color and redirected
stdout, and requires successful exit and empty stderr. This is a structural
check. Keep the version-matched reference comparison for byte parity.
The local compiler path supports Linux and Apple Silicon macOS. Intel Mac
requires the cross-built package handoff. Windows needs a separate ConPTY
fixture. Help has no cancellation protocol.

### Linux packaged raw observation

Run the opt-in probe with a trusted packaged executable from the repository root:

```sh
python3 -I -B native/platform/ci/raw.py /path/to/lando --tmpdir /tmp
```

Use an ordinary non-root account without permitted capabilities on Linux with
`openat2` available. The probe creates its own private directory on tmpfs,
ext4, XFS or Btrfs and uses only synthetic configuration roots. Build with
target Linux UAPI headers that provide `linux/openat2.h`, `linux/capability.h`
and the `SYS_openat2` and `SYS_capget` syscall constants. The platform
packaging driver syntax-checks the real C source and requires its Linux
implementation for the requested architecture before staging the integrated
Linux CLI. Set `BLOOD_CC` for a versioned Clang or a target sysroot wrapper.
With no override, the driver uses `clang` on PATH. The check uses the same
driver for the probe and frozen build. Direct Blood developer builds can
still contain the unsupported stub. Non-Linux packages retain their deliberate
stub. The compile check leaves runtime kernel, permissions and filesystem
qualification to the raw probe above. The driver uses a fresh compiler
database outside the source workspace and ignores `BLOOD_OBJ_CACHE` so a
cached stub cannot be staged. Offline dependency cache lookup is unchanged.
Run the raw probe against the staged executable for release qualification.
Record execution through an emulation wrapper as emulated.
