# Static guide acceptance

This independent Linux x64 suite measures **28 complete guide scenarios and 75
CLI invocations**. Its counts never enter the official 424 functional cases,
309 grouped contracts or 668 marker probes. The first seven shell and global
config scenarios and the remaining checks share this one denominator. Any
overlapping product tests receive no extra credit here.

## Run

Use the environment and reference layout from [compiled CLI acceptance](../README.md).
Use Python 3.10+, Git and Bun 1.5.0. Supply trusted staged executables. The
runner isolates synthetic inputs but is not a sandbox. Run without real
credentials, provider sockets, network access or user data. Choose an unused
report path outside the source and both install roots.

```bash
suite=native/acceptance/static_guides
python3 -B "$suite/guides.py" run "$source" "$reference" "$stage" "$report"
# For the generic Linux package, append --candidate-entry lando-linux-x64.
python3 -B -m unittest discover -s "$suite"
```

The reference must be a clean checkout at
`48d4e918701ed311fcef13826167c09619fdc4f2` with its compiled source receipt.
This review cohort pins the exact Linux reference binary SHA-256
`ab266104cf0c155cf451ac4f566f47e615dbe26fb0cf357c0eccd856f5c845f8`.
A different build, even at the same commit, requires a separate pin review.
Candidate entry bytes and all packaged files, including the three required
Blood notices, are recorded and rechecked. A missing or altered notice,
changed input, signal, timeout or fixture mutation aborts the run.

## Replay

Save the printed SHA-256 independently alongside the tested candidate commit.
With the same harness, Python and Bun, replay needs no stage, reference checkout,
installed modules, network or CLI execution.

```bash
python3 -B "$suite/guides.py" replay "$report" "$trusted_sha256"
```

The digest protects the supplied report against changes since capture. It
cannot attest to the origin of a report supplied with its own untrusted digest.
Replay verifies provenance, counts, order and complete records, reruns the
assertions, and compares the recomputed summary. Both modes exit 0 for complete
parity, 1 for valid evidence with differences or refusals, and 2 on invalid
evidence or reference control failures. A reference failure disqualifies that
scenario's invocations. Failed component indexes are zero-based in plan order.

## Scope and updates

| Guide | Scenarios | Invocations |
| --- | ---: | ---: |
| shell-completion | 2 | 14 |
| global-config | 5 | 11 |
| networks | 4 | 19 |
| config-lint | 11 | 12 |
| config-views | 1 | 2 |
| scripting-with-json | 5 | 17 |

The frozen plan records the source path and line, scenario ID, ordered
components and every assertion. It comes from the pinned
`buildGuideScenarioAst()` and `resolveScenario(guide, scenario, undefined)`
output, flattening resolved step components to their kind and props, including
hidden steps. Each of the 16 fixtures is a single authored YAML file. The four
empty cleanup markers require only disposal of the temporary tree. No step runs
a shell, sources completion output or executes a guide module. The plan uses
literal space-separated argv only. Adding new component kinds, quoting, fixture
files or environment overrides requires runner and pin review.

The 19 Run and 56 Verify commands include repetitions. Five more Verify
components inspect the preceding Run's error tag. Only ECMAScript regex and
nested negation appear in output assertions. The pinned JS matcher implements
that subset. The source manifest covers the six guides, 16 fixtures and five
upstream generator and matcher files. Review every change to that manifest,
the plan, the local matcher and the corresponding SHA-256 constants together.

Each side receives the same synthetic absolute paths, recreated per scenario.
The runner compares exit codes, exact UTF-8 streams including whitespace,
relative paths, modes and content digests. It checks metadata before and after
every invocation within each fixture. The router-clash case alone adds
`LANDO_ROUTER_HTTPS_PORT=80`. Only the exact three known unsupported responses
count as refusals. No refusal earns parity. This is a compiled CLI comparison
of selected guide components, not an upstream guide runner or provider test.

## Compare at one installation path

Use this layout to compare path-dependent output such as `shellenv`. Keep the
original `guides.py` reports as separate controls and replay them with that
driver. Neither layout rewrites any output. Both use the same frozen scenarios,
invocations, fixture checks and reference assertions.

```bash
python3 -B "$suite/same_path.py" run "$source" "$reference" "$stage" "$new_report"
# For generic Linux append --candidate-entry lando-linux-x64 to run.
python3 -B "$suite/same_path.py" replay "$new_report" "$trusted_sha256"
```

Use canonical, trusted install directories and an executable report volume
with room for a full reference copy (allow 300 MiB). The reference contains
only `lando`. The candidate contains its executable and the three pinned Blood
notices under `licenses/blood`. Extra files, directories and links are rejected.
The driver copies each package in turn to a fresh private root, reusing the
absolute `install/lando` path. Only the copied generic executable is renamed.
The report records original and staged file sizes, digests and modes, including
directory modes, and verifies the copies before and after each side's suite.
Offline replay checks that the recorded directory matches the two POSIX
reference assignments without executing the shell output. Retain the printed
report digest separately. These checks assume trusted binaries and stable
input trees. They cannot detect transient changes restored between snapshots.
The Linux path regression uses `/usr/bin/readlink` and `/proc/self/exe`.
