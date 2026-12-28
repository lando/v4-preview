# Compiled CLI acceptance

Use a disposable Linux x64 environment with Python 3.10+, a C compiler, Git,
Bun 1.5.0 for reference tooling and Blood 0.0.26 for the prototype. The driver
executes trusted binaries only. It gives each side a new home, Lando roots,
temporary directory and synthetic app at the same absolute paths, passes an
allowlist of environment variables, disables telemetry and closes stdin. It
does not sandbox executables or disable host networking. Run without personal
files, credentials or access to provider sockets. No live cases are selected.

## Prepare the reference

Run from the repository root. The source revision is independent of the
candidate branch. Use a clean clone to avoid mixing generated tables.

```bash
harness="$PWD/native/acceptance"
lab=$(mktemp -d)
git clone --no-hardlinks . "$lab/source"
cd "$lab/source"
git switch --detach 48d4e918701ed311fcef13826167c09619fdc4f2
export HOME="$lab"
bun run bootstrap
```

If bootstrap reports **only** a missing container helper after install and
codegen succeeded, use the repository's test stubs for offline comparisons.
Skip this export when bootstrap restored the real helper. Record which build
was used. Stubs invalidate production packaging and live container claims.

```bash
export LANDO_CONTAINER_HELPER_DIR=$(bun -e 'import {stubContainerHelperDir} from "./core/test/build/fixtures/container-helper-stubs"; console.log(await stubContainerHelperDir())')
```

```bash
(cd core && bun run build)
mkdir "$lab/reference"
cp core/dist/lando "$lab/reference/"
(cd prototypes/blood && ./setup.sh && ./build.sh)
python3 -B "$harness/gate.py" "$lab/source" "$lab/reference" \
  "$lab/source/prototypes/blood/dist" "$lab/prototype-report" --candidate-entry lando-blood --suite legacy
```

The prototype requires Clang 16+ as `clang` and access to pinned build inputs.
For a native build replace the third argument with its entire staged install
and omit `--candidate-entry` for a root-level `lando`. For nested entries use
`--candidate-entry bin/lando`. Each root must contain only installed files.
Include every required license, library, helper and data file. The gate walks
the whole root including hidden files, counts raw bytes per regular path and
rejects links and special files. It cannot detect omitted dependencies.
Source maps, build receipts, compilers and build caches stay outside the stage
unless distributed. The gate verifies the checkout, recomputes the repository
source digest and checks the staged binary against both receipt and build.

## Integrated CLI selection

Build the candidate with `LANDO_CORE_VERSION=4.0.0-dev+48d4e9187` and Blood
0.0.26. Use its real staged product, including the three pinned notices under
`licenses/blood/`. The gate verifies each notice hash and rechecks both
install manifests on exit. Set `stage` to the absolute native install root.

```bash
python3 -B "$harness/gate.py" "$lab/source" "$lab/reference" "$stage" \
  "$lab/slice" --suite slice --check selected --samples 1
```

| Suite | Cases | Functional cases | Grouped contracts | Marker probes |
| --- | ---: | ---: | ---: | ---: |
| `legacy` | 941 | 273 | 189 | 668 |
| `slice` | 108 | 108 | 107 | 0 |
| `all` (default) | 993 | 325 | 240 | 668 |

The slice repeats the original general CLI, completion, discovery and recipe
cases plus 52 additions. These exercise five shell scripts, eight cursor
positions, seven cache workflows, fourteen output/help/error cases, five
authored config views, five validation cases and eight bundled template
descriptions. It skips the remote template list and uses pipes throughout.
An empty cursor word is preserved by splitting quoted argv with `shlex`.
No shell evaluates the commands.

`functional_cases` excludes every `marker/` probe. `contract_counts` also
groups the 204 help spellings by canonical owner and both valid config
validation spellings together. Every other non-marker scenario counts once.
All spellings must pass for a group to pass. A successful subset is partial.
These are specific behaviors, never certification of a complete command.
`marker_layouts` breaks down ten projected filename sets. Use
`legacy_counts` and `legacy_functional_cases` to compare the original
denominators even on larger runs. Unselected cases remain in the report.

### Cache controls

The driver starts each side empty and invokes the actual CLI to refresh from
YAML. It compares the entire refresh envelope, including its path, and checks
fresh and stale task and service replies against known reference bytes.
Each invocation is a separate process. Input changes cover a task rename,
a new local layer, a lockfile, and an absent package manifest becoming present.
A second refresh must offer the new name. The corruption case replaces only
the synthetic tooling index with `{}` after proving a hit. The reference uses
`commands.bin`, the candidate `commands.v1.json`. A missing file earns no
credit. Every internal completion request must leave the fixture snapshot
unchanged, including cache metadata.

The native named and tooling records must agree byte for byte, be private
(mode 0600), and identify the expected version, root, services and task.
The driver checks the shape of observation and proof hashes. Behavioral
replies test invalidation. It never generates a cache, recomputes the
implementation's proof or translates one private format to the other.

## Local selection

```bash
python3 -B "$harness/gate.py" "$lab/source" "$lab/reference" \
  "$lab/source/prototypes/blood/dist" "$lab/smoke" --candidate-entry lando-blood \
  --select '^(completion/|discovery/)' --samples 1 --check selected
(cd "$harness" && python3 -B -m unittest -v)
```

Output must be a new directory. `inventory.json` lists command IDs and
spellings, recipe directories, guide fixture paths and scenario variants,
test ownership, selections and platforms. `report.json` contains the file
manifests, cases, argv strings, expected reference exit codes, per-step
observations and measured checks. Resolve a stdout or stderr hash under
`streams/` to read its exact bytes. A changed field records the zero-based
step and channel. The app tree compares relative paths, file modes and
content digests, directories and symlink targets after each step. No output
normalization is used. `reference-error` marks a failed control,
`unimplemented` a recognized native preview refusal and `missing-index`
a missing or invalid expected native publication. Other observable differences
remain mismatches. Reference and candidate stream hashes survive failures.
Run-local absolute paths can differ across reports.

`--select` searches case names by regex. An empty selection is an error.
`--check selected` exits zero only when every selected case matches,
notices verify and the stages remain unchanged. This can pass for a focused
selection while contracts remain partial and release stays blocked.
Default release mode exits one for any mismatch, execution or reference
error, missing evidence, unselected case or failed performance check.
An unexpected reference exit or empty response never counts as parity.
A timeout kills the invocation's process group. Missing platforms remain
distinct from failing cases. Release stays blocked until independent evidence
for other platforms, full scenarios, test selections, packaging and provider
workflows is integrated. No manual override is accepted.

Each measured process starts fresh. A small C parent times fork through
wait4 with a monotonic clock and records peak RSS in KiB, avoiding Python's
own high-water mark. This is process-cold with normal OS page caching.
The driver records every invocation and alternates which binary goes first.
Nine predefined workloads repeat 20 times by default, including error paths.
Percentiles use nearest rank. A timing comparison requires exact agreement
on every sample. Candidate timings for mismatches remain in raw runs.
The provisional target requires fewer installed bytes and lower p50 and
p95 latency on every repeated workload with at least 20 samples. RSS is
reported separately. See [the parity ledger](LEDGER.md) for scope and gaps.
