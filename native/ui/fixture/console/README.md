# Synthetic Windows select fixture

Run `bash test.sh` with Blood 0.0.26 and Clang 19 on Linux x86-64.
Use `bash test.sh --cross` to additionally emit Windows MSVC LLVM IR
and compile every shard to COFF for x64 and ARM64. The script checks
the target triples and COFF machine IDs with grep and Python 3. All
compiler output goes into a temporary workspace.

The model has no capabilities, FFI or dispatcher. Its records, clock,
mode words, paired handles and write counts are synthetic. The test
script stages just the pure prefix of the UI6 byte fixture under renamed
symbols to compare movement and cancellation without opening a PTY.
The handoff operation models a fixed released narration string. It never
calls a painter, acquires a real lease or reads the console.

- `records.blood.in` maps numeric [virtual keys](https://learn.microsoft.com/en-us/windows/win32/inputdev/virtual-key-codes)
  and [control flags](https://learn.microsoft.com/en-us/windows/console/key-event-record-str)
  to the three UI6 choices. Key releases and focus events spend budget.
  Up and Down wrap. Return accepts once. Escape and Ctrl+C cancel.
  Unknown input, repeated Return and oversize repeats fail closed.
  Paste is a synthetic rejection marker. Native pasted keys may be
  indistinguishable from typed events.
- `session.blood.in` models [console modes](https://learn.microsoft.com/en-us/windows/console/setconsolemode),
  a 750 ms idle deadline, a 96-unit record/repeat budget, UTF-16 write
  counts, cursor loss and reverse restoration. It records operations in
  order. A failure to restore leaves the simulated mode changed. Cleanup
  still attempts the other mode, verifies both and attempts lease release.
  No answer is returned after a failed operation.
- `main.blood.in` drives the capability-free executable and tests. Cases
  include all 19 failure positions on the successful DB path, simultaneous
  cleanup failures, short writes, ignored events, resize cancellation and
  16 four-arrow paths compared with the UI6 decoder.

Local acceptance covers VM tests, release tests and a Linux executable.
COFF checks cannot validate Windows linking, structure layout, OS calls,
blocking reads, code pages, control handlers or real console restoration.
No claim of Windows or ConPTY runtime support follows from this fixture.
