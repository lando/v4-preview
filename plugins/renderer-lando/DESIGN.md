# Renderer-Lando Design System

Use this contract when changing the bundled `lando` renderer's TTY surfaces —
both live task trees and static command output (summaries, tables, key-value
cards, lists, and verdicts). Every decorated surface shares one visual language:
the open-right Lando-pink left rail (`╭─` / `│` / `├─` / `╰─`), single-cell
status glyphs, and a dim footer verdict. [Rich prompts](#prompt-frame) are the
one exception. It is a terminal surface, not a web interface; plain, JSON,
verbose, non-TTY, and raw/scriptable commands stay undecorated.

## 0. Research Log

- Embedded refs: shortlisted Linear / Raycast / Claude CLI consoles. Picked
  existing Lando pink rail over a brand clone because the user locked the
  open-right left rail and the quiet grammar.
- Lazyweb: skipped. This is a terminal frame, not a product-screen clone.
- Imagen drafts: skipped. No imagegen path for ANSI frames.
- Perfection / React tooling: skipped. No DOM, no Lighthouse surface.

## 1. Atmosphere & Identity

A quiet operations rail. Identity at the top, one glyph per row, one verdict
at the bottom. The signature is the Lando-pink open-right left rail: `╭─` /
`│` / `╰─` with no right closure, no `LANDO OPS` banner, no status chips.

The task tree serves developers watching `lando start`. Contributors verify its
frames against golden fixtures; agents consume undecorated plain or JSON output.

## 2. Color

ANSI SGR tokens from `@lando/renderer/palette`; internal painters require an explicit palette or color decision. Terminal default background
and default foreground. Status colors are the standard 16-color palette only:
red 31, green 32, yellow 33, cyan 36, dim 2. No RGB or custom status palette.
`csi.amber` is the local name for standard yellow (33). Bright magenta 95 is
rail chrome, the active moving spinner glyph, and the opt-in brand icon, never a status color.

| Role | Token | SGR | Usage |
| --- | --- | --- | --- |
| Rail chrome | `--rail-pink` | `95` | `╭─` / `│` / `╰─` left rail, plus the active braille spinner glyph |
| Brand icon | `--rail-pink` | `95` | Opt-in Lando logo, using native terminal palette slot 13 |
| Title text | `--text-bold` | `1` | Bold identity text in default foreground |
| Success | `--status-success` | `32` | `✓` rows |
| Info completion | `--text-dim` | `2` | `•` rows for neutral, reader-owned results; counted as succeeded |
| Failure | `--status-error` | `31` | `✗` rows |
| Live / cached | `--status-info` | `36` | Running labels, wrap continuations, static `·`, `cached` |
| Pending | `--status-warning` | `33` | `◌` rows (ANSI yellow) |
| Skipped | `--status-skipped` | `2` + `36` | `–` + `skipped` |
| Secondary | `--text-dim` | `2` | Details, remediation, footer copy |

Rules:

- Never introduce a color outside this table.
- Never communicate state by color alone. Glyph or compact word first.
- Every invocation resolves one color mode, `auto`, `always`, or `never`: the first of `--color`, `LANDO_COLOR`, and global `color:` that is present decides, and `auto` or no setting defers to the host conventions. There, a non-empty `NO_COLOR` (including `0`) or `TERM=dumb` gives `never`; otherwise `FORCE_COLOR`, or its older alias `CLICOLOR_FORCE`, set to any non-empty value other than `0` or `false` gives `always`; anything else gives `auto`.
- `never` suppresses chromatic SGR without changing glyphs, text, or layout. `TERM=dumb` also keeps narration append-only. Child payload bytes are unchanged. OpenTUI prompts use terminal-default foreground/background under `never`, retain the `▶` selection indicator and `▬` tab underline, and preserve the terminal's cursor color. Standalone decision confirmations render inline as plain text. Preview, search, wizard header, breadcrumbs, and validation text follow the same per-driver theme.
- `always` styles a non-TTY stream: chromatic SGR, boxed information, warning, and lock-wait notices on stderr, decorated result summaries on stdout, and dimmed failure details, laid out at `COLUMNS` when it is a positive integer and at 80 columns otherwise. Narration stays one line per event. `always` never enables a live region, raw-mode input, prompts, OSC 99 notifications, OSC 8 hyperlinks, or QR codes.
- The CLI resolves the mode once as `RendererNarrationIO.colorMode`, and `streamStyle(isTTY, mode)` from `@lando/sdk/renderer` derives `styled` (TTY or `always`) and `color` (`styled` and not `never`) per stream. Renderer code never reads the environment.
- Title text is bold default (or tone-bold when a static document carries a verdict tone), never pink. Footer copy is dim default, not pink.
- Pink is rail chrome, the active moving spinner glyph, and the opt-in brand icon. It is not a status
  color and must not paint labels, static `·`, wrap continuations, durations,
  or footers.
- Completed-row duration is `--text-dim` after the semantic glyph+label (and `cached` / `skipped` / exit). Duration does not inherit the row's status color, including on a duration-only wrap continuation.
- No chips, no telemetry ink, no raw fractional millisecond floats.

## 3. Typography

Host terminal font. No web type stack.

| Level | Shape | Usage |
| --- | --- | --- |
| Title | `╭─ {identity}` | Tree label while running; `summary ?? label` when done |
| Row | `│ {glyph} {label}{meta}` | One task |
| Detail | `│    {text}` | Live tail, remediation |
| Footer | `╰─ {verdict}` | Running ratio, `done`, or nonzero counts |

Rules:

- Titles show identity only. No status, count, or duration in the title.
- Metadata is optional and compact: `  cached`, `  skipped`, ` (exit N)`, duration.
- Duration: omit when undefined; `<1000` is two spaces + rounded ms; `>=1000`
  is two spaces + one-decimal seconds.

## 4. Spacing & Layout

Base unit is one terminal cell.

| Token | Value | Usage |
| --- | --- | --- |
| `--rail-prefix` | `╭─ ` / `│ ` / `╰─ ` | Open-right left rail |
| `--row-gap` | one space after glyph | Glyph to label |
| `--meta-gap` | two spaces | Label to `cached` / `skipped` / duration |
| `--detail-indent` | four spaces after `│` | Detail and remediation |
| `--min-width` | 40 cells | Proven ASCII and CJK |
| `--comfort-width` | 80 / 100 / 120 | Golden widths |
| `--resize-width` | 60 cells | Resize fixture |

Grid: one column, wrap by display width in `task-tree-frame.ts`. No right rail.
CJK orphan rebalancing stays in the framer, not the grammar.

Viewport: the live tree paints on stderr at the current cursor, immediately under the
typed command. It grows and shrinks in place. Logs commit above the tree, then
the tree is rewritten below. Do not pin the tree to the terminal footer.
Full-tail expand uses the alternate screen; leaving it returns to inline paint.
A terminal stdout payload suspends the full-tail screen, and a partial payload line
keeps it suspended until the line ends, the same rule inline paint follows.
When stdout is a pipe or socket the tree does not paint; another process may be
writing to the same terminal, so narration stays append-only lines on stderr.
Native Windows TTY text writes use CRLF so every new line starts at column zero,
including summaries printed after the live region closes. Existing CRLF and
carriage-return progress remain intact; machine output and redirected streams
keep their original bytes.

## 5. Components

### Described choice preview

The preview pane remains next to the list on wide terminals, below it when stacked,
and hidden when there is no room. Long plain-text descriptions use Page Up and
Page Down to move one visible page at a time. The muted `PgUp/Dn 1-2/6` hint
reports the visible line range only when a description overflows. Keep the
highlighted choice and its original answer index unchanged; changing choices
resets the page, and resizing rewraps and clamps the current page.
For the fit check, budget eight list rows, or the choice count for shorter lists,
with a two-row minimum.

Single-select lists share filtering whether or not choices have descriptions.
One compact status row says `Type to filter` before input and labels the query
and match count during filtering. Empty results say `No matches`; Enter waits
for a match. Escape clears an active query, then cancels when the query is empty.
Backspace removes one grapheme. Filtering preserves original answer indices;
clearing the query restores the last unfiltered highlight. Resize keeps the
current highlight and preview page. The status row fits within the existing
chrome budget so it does not displace the minimum list or preview.
When validation leaves too few rows, remove the panel's blank gaps before
reducing the space for choices. Count wrapped validation lines at the current width.

### Help

`lando --help`, topic pages, and command help print without a rail. The Lando version line is bold; commands, arguments, flags, usage, and examples are cyan. The page summary and every description keep the default foreground, because descriptions are what the reader came for and dim text is hard to read on light terminals. Section headings, alternate names such as `(app:start)`, the line saying what a token runs, and footers are dim. Error and unavailable notices keep the default foreground. Undecorated help has the same text and spacing.

Each section starts its descriptions in one column, two spaces after its longest term. A term wider than 28 columns, or than a third of a narrower terminal, does not move that column: on a terminal its description starts on the next line. A terminal wraps descriptions at its width, and below 50 columns puts each one under its term with a four-space indent. A URL, flag, or code span that fits on a line is never broken. When stdout is not a terminal, nothing wraps, so every row is one line.

Pages are data (`HelpPage` in `core/src/cli/help-page.ts`), redacted field by field and then drawn by `renderHelpPage`, the only help layout code. It paints with the dependency-free SGR helpers in `core/src/cli/help-style.ts`, because the cold path must not load a renderer.

### Prompt frame

A rich prompt draws a closed rounded box (`╭─` / `│` / `╰─` with a right border), unlike every other surface. The box marks the region that owns the keyboard and holds its choices, validation, and key hints. Finished output never uses it: summaries and task trees keep the open-right rail, and standalone decision confirmations stay inline.

### Questionnaire boolean prompts and multi-step wizards

Boolean questionnaire options (`confirm` prompts inside a prompt batch, such as recipe options or tooling switches) render as a horizontal `Yes` / `No` tab-select with a `▬` underline under the active tab so selection remains legible under `NO_COLOR`. Left/Right, Up/Down, and Tab toggle; `y` and `n` submit immediately; Enter submits the highlighted tab. Optional boolean and select prompts prepend a `Skip` choice (`s` hotkey on confirm) that omits the answer instead of downgrading the batch to line input. Standalone decision confirmations (`InteractionService.confirm`) stay inline beside their preceding terminal context.

Multi-step interactive batches share one OpenTUI renderer session across questions to eliminate flicker. When terminal height permits, a bold step header (`<Title> · Step N of M`) in primary prompt text (`PROMPT_THEME.text` in color mode, terminal default foreground under `NO_COLOR`) and a muted single-line trail of answered nonsecret steps appear above the prompt panel, preferring the most recent answers behind `… · ` when narrow, and a muted key-hint row appears at the bottom of the panel. `Shift+Tab` steps back to the previous question with its earlier answer prefilled. On short terminals, optional wizard header, breadcrumb, and hint rows hide before reducing list or input space.

### Task tree

- **Structure**: title, zero or more body rows, footer.
- **Variants**: running, all-green, mixed, all-fail, expanded tail.
- **States**:
  - pending: `│ ◌ {label}`
  - running: `│ {spinner|·} {label}` plus `│    {detail}`
  - success: `│ ✓ {label}{duration}`
  - info: `│ • {label}{duration}` in dim default foreground, never success or warning color
  - cached: `│ ✓ {label}  cached{duration}`
  - skipped: `│ – {label}  skipped{duration}`
  - failed: `│ ✗ {label}{exitSuffix}{duration}` plus `│    ↳ {remediation}`
- **Footers**:
  - running: `╰─ {running}/{childCount} running`
  - all-green: `╰─ done{duration}`
  - all-fail: `╰─ {failed} failed{duration}`
  - mixed: `╰─ {succeeded} ok · {failed} failed{duration}`
- **Expanded**: `╭─ {task.label}`, one glyph row, `╰─ tail`.
- **Accessibility**: glyph plus word; 40-col wrap; no color-only state.
- A live region clears its paint timers on disposal. Background paints never hold the CLI open.
- **Motion**: braille spinner on the focused running row only. No decorative motion.
- **Layout**: open-right left rail. First paint is title, pending rows, footer, emitted together after the declared children are known. Start, restart, and rebuild may show the command title alone before their first tree. The tree replaces that title in place. If no tree starts, the title is erased on completion, failure, or renderer shutdown, not left as scrollback. Prompt-first and nested commands do not open a provisional title.

A command session keeps its task blocks in one frame until the command finishes. When the renderer resumes after a prompt without the original command session, each finished block stays in scrollback before the next one paints. A background block finishes above the selected block. An expanded tail stays open until the reader collapses it or the next block starts. Only the task summary goes into scrollback.

### Quiet trees

A tree is quiet when it succeeds in under one second, no step wrote output, warned, or failed, and no notice was written while it was open. One second is where the duration grammar switches from milliseconds to seconds. `task-tree-quiet.ts` owns the rule, and two kinds of quiet tree are not narrated:

- **Cache hit**: every step that settled reported `cached` or `skipped`.
- **Global upkeep**: the tree opened between `pre-global-start` with `triggeredBy: "ensure-running"` and the next `post-global-start`, while Lando made sure the global services another command needs were running.

A quiet tree that was open around that upkeep, the `Global services` phase of a start, keeps its completion line and nothing else in line mode, provided none of its own steps reported a result. Its rows stay in the terminal frame. Any other tree renders in full, and so does a tree of these kinds that is not quiet. A failed tree ends the upkeep, because a failed ensure publishes no `post-global-start`.

- **Terminal frame**: rows show while their tree runs. A cache-hit or upkeep tree that settles quiet leaves the frame, unless the reader expanded one of its tasks. With no rows left, a running command shows its title alone, and a finished one erases the frame without leaving scrollback.
- **Line mode**: a tree's lines are held until it settles or stops being quiet. They are written, oldest tree first, when a step writes output, warns, fails, or finishes work that was not cached, when any other line or payload is written, when the tree has been open for one second, or when the command ends with the tree still open. The output is the line stream in event order without the trees that were left out. A terminal whose live region cannot start narrates lines by the same rule.
- **Events**: every renderer receives the same events. plain, JSON, and verbose narrate all of them.

### Static command documents (`@lando/sdk/ui`)

All human-facing static command output (built-in commands via `UiDocumentResult`
and plugin commands via `Renderer.output.document`) uses declarative
`@lando/sdk/ui` documents painted in the same visual language as the live task
tree. Command specs and modules never import `@lando/renderer/ui` directly
(enforced by the `renderer` boundary rule). Closed boxes (`╮`/`╯`), fill dashes,
and `[OK]`/`[WARN]`/`[FAIL]` status chips are retired.

State each fact once: a section heading should not repeat the panel title, and a detail should add something to its row. Omit empty fields and zero counts unless the absence itself matters, such as when no services are ready.

- **Variants**:
  - **Panel (`variant: "panel"`, default)**: open-right pink rail (`╭─` / `│` / `├─ Next` / `╰─ {footer}`). Counts and summaries belong in `footer` so `╰─` carries the bottom verdict.
  - **Compact (`variant: "compact"`)**: lightweight 1–2 line glyph-led verdict (`✓ {title}  {subtitle}`) with 2-space indented concise body and `↳ {step}` hints — used for quick single-action confirmations (`share:stop`, `plugin:remove`, `plugin:unlink`, `plugin:trust`, `config:set`, `remote:add`, `remote:remove`, `app:trust --revoke`, `scratch:stop`/`destroy`, no-op `stop`/`destroy`) so trivial actions do not open a multi-line frame. Documents with `sections` always render as `panel`.
- **Frame (`panel`)**:
  - Header: `╭─ {title}` — pink `╭─`, bold default title (or tone-bold when the document carries a verdict `tone`). `info` is not a verdict: lists, configuration views, and empty states keep the bold default title. Optional dim subtitle directly beneath under `│ `.
  - Body: optional top-level `blocks`, followed by zero or more titled `sections` (separated by a blank `│` rail line and a `├─ {title}` branch with pink `├─`, dim section title, and optional tone glyph). Section titles use sentence case (`Route patterns`), except names, identifiers, and acronyms, which keep their own spelling: `lando doctor` titles a section `lando-roots` because `--section` takes that value.
  - Next steps: `├─ Next` divider (pink `├─`, dim `Next`), followed by cyan command lines (`│ {step}`).
  - Footer: `╰─ {footer}` (pink `╰─`, dim footer wrapped cleanly without overflowing width; bare `╰─` when omitted).
- **Blocks** (composable inside document `blocks` or any `section.blocks`):
  - **Status rows (`rows`)**: single-cell status glyphs (`✓` ok, `!` warn, `✗` error, `·` info, `◌` pending, `–` skipped) plus label and optional dim value (keeping the two-space gap and dim value styling even when the value wraps onto continuation lines). Optional `fields` render either packed (`a: 1 · b: 2`, default) or column-aligned (`label : value`, `fieldLayout: "aligned"`). Optional dim `detail`, hanging `↳ {remedy}` with cyan backtick code spans, OSC 8 `href`, and `muted` rows.
  - **Tables (`table`)**: dim uppercase column headers normalized automatically by the rail painter, grapheme/CJK display-width aligned cells, optional cell `tone` (with glyph), `href`, `muted`, `codeSpans` (opt-in cyan backtick spans), and right/left column alignment. When the terminal is too narrow to keep the table within column budget, rows automatically stack into labeled `label : value` cards under the rail so nothing overflows or clips. Empty tables render a dim empty message (`(none)` by default).
  - **Key-value lists (`kv`)**: aligned dim labels (`label : value`) under the rail with automatic stacking when a label is too wide, plus optional per-item `tone`, `href`, `codeSpans`, `detail`, and `remedy`.
  - **Lists (`list`)**: plain or bulleted (`• `) items under the rail with optional `tone`, `href`, `codeSpans`, `detail`, and `remedy`.
  - **Prose (`text`)**: word-wrapped paragraph under the rail with optional `tone`, `dim`, and cyan backtick code spans.
  - **Code / verbatim (`code`)**: verbatim lines under the rail so copyable paths, diffs, and untyped snippets stay unwrapped and preserve exact whitespace and bytes. When `language` is `yaml`/`yml` or `json`, applies restrained 16-color styling — cyan mapping keys (`--status-info`), dim structural punctuation and comments (`--text-dim`), and default foreground values (monochrome under `--color=never`) — and wraps overflow lines cleanly inside the rail budget.
  - **Diffs (`diff`)**: semantic change rows with explicit non-color markers (`+ ` green add, `~ ` amber change, `- ` red remove, `· ` dim unchanged), optional dim `before → after` / value trailer (staying dim across wrap continuations), and optional dim `detail`.
  - **Callouts (`callout`)**: prominent tone-headed notice (`! Preview  Dry run — no files were written.`) with optional cyan backtick code spans and hanging `↳ {remedy}` — used uniformly for dry-run previews, refusals, and safety notices.
- **Plain and machine modes**: `--renderer=plain`, non-TTY streams without forced color (`--color=always`, `LANDO_COLOR=always`, `color: always`, `FORCE_COLOR`, or `CLICOLOR_FORCE`), CI, and JSON never emit rail glyphs, chromatic SGR, or OSC 8 hyperlinks (`verbose` publishes the `color` capability on TTY stderr or forced color unless color mode is `never`, without rail framing). Raw/scriptable commands and projections (`version`, `shellenv`, `app:config get`, non-raw `app:config --path`, resolved `app:config --format=yaml`, `global:config get`/`--path`, `config get`/`--path`, `config:translate` preview, `logs`, `exec`, `ssh`, `shell`, `bun`, `x`, `events:follow`) write raw output directly without a document frame.

### Information and warning messages

- **Structure**: `i {body}` for information and `! {body}` for warnings, one ASCII marker followed by one space. A warning's notice text is its body plus its remediation, joined by a space, or by a line break when the body spans lines.
- **Layout**: each marker occupies one cell. Emoji presentation of `ℹ` and `⚠` can overlap the following space in Windows terminal fonts, so TTY messages use text `i` and the task warning marker `!`.
- **Modes**: plain messages retain the shared undecorated formatter. So do non-TTY messages, unless the host forces color.

### Tooling live status

- **Structure**: one footer line in the inline live region, under streaming command output.
- **Copy**: `╰─ executing {tool}{duration}` using the quiet duration grammar (`  400ms` / `  12.4s`).
- **Color**: pink rail chrome on `╰─`; dim footer copy, including the duration. No spinner in this footer.
- **Lifecycle**: appears when a TTY tooling command starts; the elapsed duration ticks in place; the line is erased when the command completes. It does not remain as scrollback.
- **Layout**: inline on stderr at the cursor, not pinned to the terminal bottom. The Renderer output channel owns text and byte payloads. For payloads targeting a terminal on either fd, erase the footer on stderr, write the original bytes to their original fd, then repaint on stderr. Redirected stdout never interacts with the footer. Partial payload lines defer repaint until their terminating newline, tracked from the final byte without decoding the payload.

### Machine modes

plain, JSON, verbose, non-TTY, and CI stay undecorated. They do not use this
rail, these glyphs, or these colors. A host color force is the exception: the
`lando` renderer then styles non-TTY notices and result summaries, and `verbose`
publishes the `color` capability. plain and JSON stay uncolored either way.

Non-TTY `lando` narration leaves out [quiet trees](#quiet-trees). plain, JSON,
and verbose print every event.

Every renderer message, live tree, prompt, alternate-screen tail, and OSC 99
notification uses stderr. stdout carries only command results and payloads.
Narration capabilities and dimensions describe stderr; result summaries use
stdout's own terminal state and width. Rich prompts need terminal stdin and stderr;
`--interactive` without them falls back to line prompts.

### Lando logo

- **Structure**: a solid planet, outer circle, and tapered orbit rising about 16 degrees from left to right, drawn with Unicode braille cells. Match the original Lando mark: the orbit has a broad lower edge and an offset inner cutout, not a uniform ellipse stroke.
- **Sizes**: 8x4, 10x5, 12x6, 16x8, 20x10, 24x12, 32x16, 48x24, and 64x32 columns by rows. The 2:1 cell grid assumes a terminal cell roughly twice as tall as it is wide.
- **Layout**: choose the largest complete icon fitting both content dimensions, then center it. Padding and borders reduce the available space. Below 8x4, paint nothing. Resize from the component's layout, not the whole terminal's dimensions.
- **Color**: existing Lando pink, native indexed palette slot 13. No embedded ANSI escapes or fixed RGB color.
- **Placement**: opt-in identity artwork for welcome and empty-state screens. It is not automatically added to task trees, prompts, logs, or machine output.
- **Lifecycle**: the caller provides an already acquired OpenTUI module and renderer. The component owns no terminal, timers, or global resize listeners; destroy it with its parent renderable tree.
- **Source**: `src/logo.ts` owns the pure rasterizer and supported sizes. Geometry is measured in the original mark's 282x282 coordinate space: outer radius 141, inner radius 123, and planet radius 65. The orbit uses an outer ellipse minus a smaller, offset ellipse. Approved text fixtures live in `test/__frames__/logo-*.txt`; do not stretch or wrap a smaller frame to make a larger one.
- **Small-size consistency**: use a 4x4 area sample per braille dot. Below 16 columns, pull the planet edge inward by up to one third of a dot, tapering the correction to zero at 16 columns. The 8-, 10-, and 12-column planets must not grow narrow two-dot caps above or below their round bodies.

Create the component inside an existing TTY OpenTUI surface:

```ts
import { createLandoLogo } from "@lando/renderer-lando/opentui/lando-logo";

// openTui and renderer are the host's already acquired module and renderer.
const logo = createLandoLogo(openTui, renderer, {
  id: "welcome-logo",
  width: "100%",
  height: "100%",
});
welcomePanel.add(logo);
```

Give `welcomePanel` a bounded height. For plain text assets, import
`renderLandoLogo` and `pickLandoLogoWidth` from `@lando/renderer-lando/logo`.
`renderLandoLogo(48)` returns `{ width, height, lines, content }` without loading OpenTUI.

## 6. Motion & Interaction

| Type | Duration | Usage |
| --- | --- | --- |
| Spinner | 30fps live region | One running row; moving braille glyph is `--rail-pink`, label stays `--status-info` |
| Reduced motion | static `·` | Static `·` stays `--status-info`; no pink content glyph |

Rules:

- Animate only the running glyph. Never animate layout or color.
- Pink on the spinner is an active-motion exception, not a status color.
  Wrap continuations, static `·`, and settled rows keep their semantic tokens.
- Expand/collapse swaps the frame to the compact tail. No extra chrome.

## 7. Depth & Surface

Strategy: borders-only, and only the left rail.

| Type | Value | Usage |
| --- | --- | --- |
| Title | `╭─` | Identity |
| Body | `│` | Rows and details |
| Footer | `╰─` | Verdict |

No right `╮` / `╯`, no fill dashes, no boxed panels, except the [prompt frame](#prompt-frame).

## 8. Accessibility Constraints & Accepted Debt

### Constraints

- State is a glyph or a compact word, never color alone.
- 40-column ASCII and CJK frames stay inside the cell budget.
- Screen-reader / CI consumers use plain or JSON, not the TTY rail.

### Accepted Debt

| Item | Location | Why accepted | Owner / Exit |
| --- | --- | --- | --- |
| Right-rail style helpers still exist | `styleBodyFrame` / `styleBottomFrame` | Framer still knows how to paint a closed box that this grammar never emits | Leave until a closed-frame surface returns |
