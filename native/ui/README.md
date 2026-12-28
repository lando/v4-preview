# Native UI

This Blood library covers selection, layout and synchronous terminal output. It has no
package dependencies. Add `ui` to the native workspace pinned to Blood 0.0.26
and declare `Dep { name: "ui", caps: [.Env, .Stdio] }` in the calling package.
The CLI dispatcher is a separate integration step.

## Calling from the CLI

1. The dispatcher scans only Lando-owned flags. Give `ui.Flags` every color,
   renderer and log-level occurrence in argv order. An empty vector means
   absent, `.None` means a missing value or empty attached value and
   `.Some("")` means an explicit separate empty argument. Pass
   `protocol_stdout` for protocol commands. The caller handles reserved flags,
   selection ownership hints and command-specific format support.
2. Call `ui.host()` once or inject `ui.Host`. Resolve
   `ui.resolve(flags, host, config)?` with global `ui.Settings`. Catch
   `ui.SelectionError` and route it through the CLI failure boundary. The
   returned policy separates stdin interactivity, stdout style and stderr
   style. `yes` allows defaults independently of interactivity.
3. Use `policy.result_format(ui.FormatFlags { ... })` then
   `policy.route(ui.Output { format, ... })`. An empty serialization field means
   the route has no envelope. Callers supply frame, report, live and projection
   facts and own event consumption and result serialization.
4. Redact fields upstream, before layout or encoding. Strip ANSI from help
   and redact row summaries and asides as mid-line text. Apply streaming
   redaction before constructing chunks. Never pass unfiltered plugin data,
   environment values or raw errors to the formatters.
5. `ui.help(page, policy, host, stdout_columns)` accepts a live column count
   or zero if unknown. `ui.plain_document` supports rows, key/value pairs,
   lists, tables, text, code, diffs and callouts. Pass "(none)" for the
   default empty list or table text. Project table cells to their text.
6. `ui.plain_report` and `ui.json_report` take a projected `ui.Report`.
   Supply ISO timestamps, valid structured fields and unique extra keys.
   `ui.log_json(policy.log_level(), event)` returns an empty string when
   suppressed. Skip the entire write in that case. These formatters and
   `ui.chunk_frame` return no trailing newline.
7. Create one `let terminal = ui.committer()` per invocation. After cleanup,
   return `terminal.commit([ui.line(.Stdout, text)], status)`. Use
   `.Stderr` for diagnostics and `ui.Write.Bytes` for binary payloads.
   A failed write stops the document. Broken pipes return 141 and other I/O
   errors return 1. Later commits retain the first status.

## Verification and size

Run `./test.sh` on Linux x86-64 with Blood 0.0.26, Clang 19, binutils,
Bash, Python 3 and Bun 1.5.0 on PATH. It builds a temporary workspace
offline. Only the test oracle uses Bun. The runner compares 320 routing
decisions, 16 help layouts and an eight-block document against the checkout's
TypeScript functions. Other checks use fixed synthetic expectations. The
probe accepts only fixture switches and has no app or provider access.

The stripped release probe was 280,984 bytes on Debian 13, 204,880 bytes
above a 76,104-byte write-only entry. That delta includes probe code and
fixture data. The only ELF dependency was libc. The script measures 50 fresh
help processes with warm filesystem caches, including Python launch overhead.
These figures do not predict the size or startup time of an integrated CLI.

## Remaining work

- Only Linux x86-64 has been exercised. Linux arm64, macOS, Windows and
  other targets are unverified. Windows TTY newline translation is absent.
- Four renderer modes and five result formats have routing coverage. Actual
  event consumers, envelope/result/event encoders, YAML and jq belong to
  integration. Only stdout/stderr chunk frames are encoded here.
- Interactive coverage ends at gating and quiet interruption output. Prompt
  delivery, leases, raw input, resize handling and cancellation of blocked
  writes remain open. No global quiet switch was found in the reference.
- Keep the task tree, decorated rail and pretty TTY logger independently
  buildable when ported. A plain-only build lacks cursor updates, keybindings,
  progress tails, rich links, terminal styling of summaries and pretty logs.
  A full distribution still needs all those behaviors.
- Plain diagnostics omit wrapping of leading details. Diagnostic escaping
  also escapes emoji joiners. CJK line-break punctuation is approximate.
  Empty usage and aside strings count as absent. Logs accept only string
  messages and annotations. Extras with reserved keys cannot override
  diagnostic identity.
- The existing 17 renderer and 54 renderer-lando test files, the wider
  TypeScript gates and the integrated CLI have not run in this isolated pass.
