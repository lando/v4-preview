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
   facts and own event consumption, result validation and projection.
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
   errors return 1. The linear owner cannot be cloned or dropped. Its final
   `commit` consumes it, including for silent results (`commit([], status)`).
   If completion and fallback paths compete, use `terminal.attempt(writes, status)`
   before the final commit. The first attempt fixes the status and suppresses
   every subsequent write, including after partial failure. Callers that used
   repeated `commit` must change all but the last call to `attempt`.
   Hosts must still create only one owner for a run. These synchronous writes
   cannot abandon a blocked descriptor on cancellation.

## Machine output

Supply an upstream-redacted `Envelope` with a typed `Outcome`. Success always
carries a result. For failures, `partial: .None` omits the result while
`.Some(.Null)` emits JSON null. `json_envelope`, `yaml_envelope`, `result_frame`
and `event_frame` return text without a final newline. YAML emission can fail
with `std.json.Bad` or `YamlError`. Plan the full terminal document before
calling the existing committer. For framed output, emit exactly one terminal
result frame. The caller owns status and streaming order.

- Use `selection_diagnostic` on an already-redacted selection error.
  `tagged_diagnostic` projects supported fields into the command envelope.
  Unsupported fields, repeated scalar fields, display-only tails and blank
  remediation fail explicitly. A command with additional typed fields needs
  its own projection. The machine encoder accepts schema-validated wire values
  in wire order, including trace, deprecations, issues and failure context.
  It strips a direct result's private `redactionTokens` property. These encoders do
  no implicit scanning, schema decoding or jq evaluation.
- Use `project_report` for a display diagnostic. Give it the primary error
  and nearest causes first. It considers four causes, deduplicates advice
  and distinguishes cleanup, peer and rollback details. The caller owns
  domain guidance, approval suppression, template exposure handling and
  already-redacted paths, issue lines and output tails.
- `plain_message`, `json_message` and `verbose_message` support info, warning
  and error narration. `LogEvent.attributes` carries redacted JSON values
  and takes precedence over same-name string annotations. Never feed raw
  logs, exceptions or environment data to these APIs.
- The warning budget is 100 entries and 65,536 UTF-8 bytes including array
  delimiters and any omission notice. The dropped-event notice follows it.

## Opt-in redaction

The dispatcher can create one pure `let r = ui.redactor(tokens)` per invocation
with explicitly supplied authoritative UTF-8 literals. Register every value
before producing output. The service reads no environment, files or logs.
Neither masking a secret field nor stripping direct result metadata registers
its contents for later matches.

- Use `r.text(text)` on complete plain fields. The scanner covers literal
  overlap, ordinary secret-name assignments with `=` and common Bearer
  credentials. Ambiguous interactions may suppress the entire string.
- Use `let envelope = r.success(command, result)?` on a schema-validated,
  wire-ordered JSON value, then `ui.json_envelope(envelope)`,
  `ui.yaml_envelope(envelope)?` or `ui.result_frame(envelope)`.
  Use `r.selection_failure(command, error)?` for selection errors and
  `r.event(event, payload)?` for event frames. For independent fields use
  `r.value(value)?`. This masks dynamic keys, disambiguates collisions,
  replaces inline mount strings with byte counts and masks structured
  secret fields. Secret arrays retain their shape, booleans, nulls and
  empty strings. Other envelope and frame metadata remains the caller's
  responsibility. Adding raw fields afterward defeats this boundary.
- For each complete decoded UTF-8 channel, bind its independently known byte
  count and authoritative registry before accepting fragments. The linear
  stream replaces the old zero-argument constructor and late-bound registry.
  Use `let s = ui.stream(.Some(bytes), .Some(r.clone()))?`, then
  `s.append(chunk)` for each fragment. Call `s.finish()?` once before
  constructing a chunk frame, or `s.discard()` on cancellation or uncertainty.
  Both consume the owner. An oversized append discards all buffered text and
  latches overflow until finish. Never restart or divide a channel into windows.
- Missing length, missing or rejected registry, lengths above 65,536 bytes,
  wrong byte counts and uncovered trailing prefixes of registered tokens
  withhold output. A complete registered match covering the suffix is safe
  to mask. Short prefixes can conservatively refuse benign messages.
  `.Some(ui.redactor([]))` explicitly asserts no known literals. Never use
  it for unknown tokens. The host must validate the registry and source.
  Ownership cannot detect omitted tokens, forged byte counts, independent
  channels created from copies of input, or prove actual EOF. No live output,
  byte decoding, cross-channel matching or original chunk timing.
- Reject output on any redaction error. Emit only a fixed safe diagnostic.
  Text falls back to `[redacted]` for excessive input or registry size.
  The registry accepts 128 nonempty entries totaling 65,536 bytes.
  Projection limits are 64 levels below the root, 65,536 visited nodes
  and 1 MiB of visited keys and scalar text per value. A masked name has
  128 collision attempts. Individual text inputs are capped at 1 MiB.

This subset cannot sanitize arbitrary raw logs, argv, errors or serialized
documents. It lacks source discovery, encoded variants, URL and signed-query
handling, flags, YAML and JSON text parsing, vendor patterns and full SDK
profile exceptions. Some public defaults and references are overmasked.
Only pass known supported projections and withhold unsupported data.
No host is bound to this API by default.

## Task narration and fixed terminal frames

Use one `ui.task_display()` per declared tree on a human narration route.
Map child IDs to declaration indices in the host. Send `display.consume(event)?`
an `Open` followed by `Start`, zero or more `Detail` events, and `Complete`
or `Fail` per child. Concurrent children within this tree are fine. Supply
`Close` with actual settled counts. Interrupted and failed trees may end
early. Success requires every child to have finished successfully. Invalid
transitions fail before changing the display. Limits are 128 children and
4,096 UTF-8 bytes per input field.

Only pass complete, already projected and redacted fields, including IDs,
labels and remediation. The display escapes terminal controls. It has no
live redactor. Withhold arbitrary logs, partial tokens and unsupported input.
If using the bounded channel above, wait for successful finish before
considering any output for display. Never split sensitive text into events.

- For plain output, write the returned delta to the narration channel as is.
  It includes newlines. Send `Elapsed { ms }` from a monotonic clock measured
  from Open at 1,000 ms. Fast cached or skipped work can stay silent.
  `Release` flushes an open tree before a notice or early scope exit.
- For a monochrome TTY, discard plain deltas and call
  `painter.paint(display, tick)?` after each event or animation tick. Create
  one `ui.task_painter(columns, rows)` per tree. Tick zero selects the dot,
  positive ticks cycle the spinner for all running rows. Only the newest
  four detail lines appear per running task. `display.frame(tick)` returns
  the logical rows even while quiet narration holds back painting.
- Require an exclusively owned fixed viewport on a cursor-capable terminal,
  starting on a fresh line. Reserve a spare column and row. The host must
  gate on renderer, TTY and terminal capabilities. On `Viewport`, write
  `painter.clear()` only if the cursor and geometry are still known, then
  fall back to plain narration. Never mix other writes into a live block.
  Stop after a short or failed write. Patches assume full, ordered delivery.
  Cancellation of blocked writes and resize recovery are unsupported.
  Use the existing one-shot committer separately for the final document.

This model covers one fixed tree without restarts, dynamic children,
nested upkeep, expanded tails, colored typography or prompt
input. The host supplies timing and owns signal handling and exit status.
The fixture writes synthetic events directly to stderr and reads no input.

## Wrapped task view and select presentation

For automatic fallback use `let view = ui.task_view(columns, rows)` on a
fresh line with an exclusive fixed cursor region. Supply the actual available
region, including one spare row and column. Write each complete
`view.update(event, tick)?` result in order. This owns its own display and
painter. The strict UI4 painter still rejects oversized frames. To get only
logical wrapped rows, use `display.wrapped(tick, columns, limit)?` with the
usable column count and maximum rows.

The view wraps task text, hangs details under the label and truncates the
header and footer. It switches permanently to plain narration below 16
columns or three rows, when wrapped lines overflow, or before its replay
buffer would exceed 65,536 bytes. The transition clears previously painted
rows and returns all released plain narration once, including the triggering
event. The buffer limit does not cap the size of a returned patch. Before
another writer takes over, write `view.release_cursor()` to force a handoff
including held lines. Check `view.is_plain()` to observe the transition.
Never clear or replay after a short write, I/O error, lost cursor or unknown
resize. The caller must stop on those conditions.

For a select prompt with described choices and no wizard steps, supply
complete pre-redacted metadata in `ui.SelectPrompt`. The host already knows
the filter text, match count and total. `ui.select_panel(prompt, cols, rows)`
allocates space for the title, body, validation issue, filter and at least
two list rows. On `.None` withhold the panel. Do not infer an answer.
The conservative minimum is 26 columns and eight rows plus validation.
Use `ui.description_window(panel.layout, title, description, offset)` for
the selected choice. The lower-level `ui.preview_layout` assumes the caller
already budgeted all outer rows. It follows the SDK's minimum geometry even
when the physical terminal is smaller.

Inputs are display strings only. Text is capped at 8,192 UTF-8 bytes per
field before escaping. Oversized issues reject the panel. Inline terminal
controls and joiners are escaped. Unicode width and CJK wrapping remain
approximations. No input polling, answer selection, action dispatch, secret
handling, validation logic, resize handling or OpenTUI dependency is added.
Filter hints and page labels model the reference presentation only.

## Verification and size

Run `./test.sh` on Linux x86-64 with Blood 0.0.26, Clang 19, binutils,
Bash, Python 3.10+ and Bun 1.5.0 on PATH. It builds a temporary workspace
offline. Only the test oracle uses Bun. The runner compares 320 routing
decisions, 16 help layouts and an eight-block document against the checkout's
TypeScript functions. With the repository dependencies installed, the
machine probe also compares 29 complete outputs against this checkout's
SDK and Effect 4.2.1. Those cover six sets of JSON, YAML and terminal frames,
one event frame, nine message renderings and a structured log. A projected
bug report has a fixed synthetic expectation. Another 69 comparisons exercise
13 text inputs, six machine outputs and all 50 two-way splits of one synthetic
ASCII channel against the SDK's complete stdout frame. The task oracle
compares 14 plain deltas and 14 logical frames with LineNarration and
renderTreeFrame. It also checks 42 wrapped frames at 10, 16 and 32 columns
and the automatic fallback output. The prompt probe compares 30 composed
panels and preview windows across five widths, three heights and two queries
with the TypeScript layout functions. Native cursor patches have separate raw PTY snapshots.
If dependencies are absent, the SDK comparisons print SKIP. To run it with an isolated install, set
`UI_SDK_MODULES` to an absolute directory containing Effect 4.2.1 and semver
7.8.6. The test stages the SDK source and disables Bun auto-install.

Stripped release probes measured on Debian 13 with Blood 0.0.26 and Clang 19
using `--release --opt z` linked only libc.

| Probe | Bytes |
| --- | ---: |
| Minimal write | 76,104 |
| Previous UI at 8fcdb34e1 | 280,984 |
| UI2 without the fixture's YAML calls | 354,712 |
| UI2 with YAML | 420,248 |
| UI3 with YAML and redaction | 453,016 |
| UI4 with task rendering and fixtures | 473,496 |
| UI5 with wrapping, fallback and prompt fixtures | 502,168 |

UI5 adds 28,672 bytes over UI4 including fixtures. The release probe still
links only libc.

The task probe adds 20,480 bytes over UI3, including synthetic events.
For comparison, the Linux x64 shared library in the lockfile-pinned
`@opentui/core-linux-x64` 0.8.0 archive is 5,210,768 bytes. The existing
build embeds one target library (see `scripts/build-opentui-native-stubs.ts`).
OpenTUI also supports prompts and other features outside this slice. The
size difference cannot predict full CLI savings.

The UI3 increase of 32,768 bytes over UI2 includes synthetic test data. In a
disposable build removing the two YAML lines in the machine probe saved
65,536 bytes but dropped YAML output. Keep YAML reachable for a complete
CLI. The script measures 50 fresh help processes with warm filesystem caches,
including Python launch overhead. These figures do not predict the installed
size or startup time of the integrated CLI.

## Remaining work

- Only Linux x86-64 has been exercised. Linux arm64, macOS, Windows and
  other targets are unverified. Windows TTY newline translation is absent.
- Four renderer modes and five result formats have routing coverage. Actual
  event consumption, jq, schema-specific projections and encode-error
  fallback documents remain open. Arbitrary diagnostic rest fields and
  nested machine error causes are unsupported. The YAML emitter supports
  the default scalar style and up to 256 nested levels. It preserves integer
  tokens, including values beyond JavaScript's safe integer range. Inputs
  with different numeric lexemes or key ordering can differ from Bun.
- Interactive coverage includes fixed monochrome task patches. Prompt
  delivery, leases, raw input, resize handling and cancellation of blocked
  writes remain open. No global quiet switch was found in the reference.
- Keep the decorated rail and pretty TTY logger independently
  buildable when ported. A plain-only build lacks cursor updates, keybindings,
  progress tails, rich links, terminal styling of summaries and pretty logs.
  A full distribution still needs all those behaviors.
- Plain diagnostics omit wrapping of leading details. Diagnostic escaping
  also escapes emoji joiners. CJK line-break punctuation is approximate.
  Empty usage and aside strings count as absent. Logs accept only string
  messages with structured annotations. Extras with reserved keys cannot override
  diagnostic identity.
- The existing 17 renderer and 54 renderer-lando test files, the wider
  TypeScript gates and the integrated CLI have not run in this isolated pass.
