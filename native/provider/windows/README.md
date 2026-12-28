# Windows x64 Docker named-pipe contract

This directory is a disposable test outside both Blood workspaces. Docker documents
[`npipe:////./pipe/docker_engine`](https://docs.docker.com/desktop/troubleshoot-and-support/faqs/general/)
as its Windows default. The executable never opens that endpoint. It takes no
target argument, reads no Docker context and has no daemon, TCP or WSL fallback.

## What runs

`check.py` assembles a temporary Blood 0.0.26 workspace with unchanged provider
Blood sources, a dedicated test manifest and an alternate implementation of
`lando_provider_get_v2`. No Unix transport source or product manifest is replaced.
The only accepted selector/target pairs are literals in `adapter.c`. They cover
GET info, the 1.43 → 1.44 retry, filtered list and one full-ID inspection.
The selector in the socket field is a fixture key. It cannot name a pipe.
The Blood entry point checks 17 scenarios by exit status and prints no peer data.

On Windows each exchange creates a fresh local, first-instance, remote-rejecting
byte pipe with a 128-bit random suffix. The sole client connects to that same
instance before the server reads, as permitted by
[CreateNamedPipe](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-createnamedpipea).
The server verifies the GET bytes and sends a fixed reply in fragments.
Only the synthetic peer writes responses. An actual server handle close supplies
EOF for close-delimited or truncated messages.

One five-second deadline covers an attempt. Overlapped reads and writes check
a manual-reset cancellation event before and after each operation. Pending
operations race that event and the remaining deadline. On interruption the test
calls [CancelIoEx](https://learn.microsoft.com/windows/win32/api/ioapiset/nf-ioapiset-cancelioex)
and drains completion before releasing the buffer. Draining can outlast the
deadline. A separate 20-second process watchdog bounds the whole test.
Cancellation and timeout are injected on a pending read after one reply byte.
Pre-cancellation and a missing event exercise early return. No external cancel
handle or stdin bridge is implemented.

Pinned llhttp handles response parsing. The adapter permits HTTP/1.0 and 1.1,
interim responses except upgrade, content length, chunked and EOF bodies.
It caps decoded bytes at 4 MiB and framing overhead at 64 KiB. Final response
version headers alone inform negotiation. Duplicate or oversized values become
invalid. No lengths are published on failure. The provider ABI maps 0–5 to
unavailable, cancelled, too large, timeout, cancellation error and invalid
request respectively. This closed test cannot establish interoperability with
a running Docker daemon.

## Offline prerequisites

Stage the upstream [llhttp 9.5.0 generated release archive](https://codeload.github.com/nodejs/llhttp/tar.gz/refs/tags/release/v9.5.0)
with SHA-256 `956d68fbe263eecd774aadc4e8880fdb380526f712745ab4ee1402d251a3b362`.
The script verifies the archive and copies only the named source and header
files. Keep its MIT notices with any future distribution. The harness makes
no downloads and discards all temporary builds.

## Platform owner handoff

Use the [platform Windows x64 procedure](../../platform/README.md#native-windows-x64-validation)
on a fresh native Windows x64 runner, with the verified Blood 0.0.26 compiler,
Clang, the Windows SDK and x64 developer environment on PATH. No Docker
installation, credentials, admin permissions or engine sockets are needed.
Run this from the repository root in PowerShell 7 after platform verification.

```powershell
if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne "X64") { throw "Need native Windows x64" }
py -3.12 native/provider/windows/check.py ..\llhttp95.tgz
if ($LASTEXITCODE) { throw "Provider pipe verification failed" }
```

Record the exact commit, runner and compiler versions, elapsed time, both PASS
lines and reported executable size and digest. Only the native path exercises
the pipe, cancellation event, timeout, handle cleanup and disconnect. Native
Windows execution remains pending.

## Linux checks

Use Python 3.12, Blood 0.0.26 and Clang 19. The second command additionally
needs Zig 0.14.1 and GNU objdump.

```sh
python3 native/provider/windows/check.py ../llhttp95.tgz
python3 native/provider/windows/check.py ../llhttp95.tgz --cross
```

Both paths run host parser tests over fragmented, invalid and boundary frames.
The first runs the compiled Blood contract using single-byte memory replies.
Cancellation and timeout codes are simulated there. The second emits Windows
MSVC-targeted Blood IR and uses Clang's x64 MinGW target for COFF generation
and Zig's MinGW runtime and import libraries for the PE link. It checks the
machine and Win32 imports without executing the result. This mixed-toolchain
link is experimental and differs from a native MSVC release build.

The Linux check produced a 465,336-byte executable. The cross-linked x64 PE
measured 988,160 bytes with llhttp compiled in. Its ten import names include
Kernel32, bcrypt, synchronization and Universal CRT API sets. Imports do not
establish resolved system file sizes. The test ships no product files.
