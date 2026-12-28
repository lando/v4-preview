# Cooperative deadline fixture

Run `python3 -B check.py` here with a native C11 compiler, or select one with
`--cc clang`. The driver builds only `test.c`, verifies binary architecture
with the repository platform helper, and runs only the host build with a
five-second outer timeout. It uses local tools only. It also checks available
GNU Linux and MinGW cross compilers and the alternate architecture on macOS.
Supply another installed toolchain with e.g. `--cross windows-arm64 /path/to/aarch64-w64-mingw32-clang`.
A requested compiler failure is fatal. Cross checks verify linked executables,
without claiming runtime coverage.

Include `lando_clock.h` after enabling POSIX 2008 interfaces on Linux or
macOS. Call `lando_clock_start(&budget)` once on a local `lando_clock` and
`lando_clock_poll(&budget)` on that same thread. Continue **only** for
`LANDO_CLOCK_RUNNING`. Expiry and clock errors latch until another start.
The 20 ms CPU and 250 ms elapsed budgets use CLOCK_THREAD_CPUTIME_ID and
CLOCK_MONOTONIC on POSIX. Windows uses GetThreadTimes (kernel plus user)
and QueryPerformanceCounter. Reads are subject to OS clock granularity,
especially thread accounting on Windows. Polling cannot preempt a blocked
or non-cooperative operation. No runtime or production package uses this header.

Linux x86-64 passed with GCC 14.2 and Clang 19.1.7. Checks include a real
sleep and busy loop, exact tick boundaries, regressing samples and simulated
read failure through a null sample. Real OS clock failures were not induced.
Linux ARM64, Windows x64/ARM64 and Darwin x64/ARM64 were neither compiled
nor run here. The host lacks an ARM64 Linux cross compiler, Windows SDK or
MinGW toolchains, and Apple SDK. No substitute platform headers were used.
