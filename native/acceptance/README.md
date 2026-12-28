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
  "$lab/source/prototypes/blood/dist" "$lab/prototype-report" --candidate-entry lando-blood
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
content digests, directories and symlink targets after each step. Cache
contents outside the app are private implementation details. The cache flow
checks their effect on the next invocation. No output normalization is used.
Run-local absolute paths can differ across reports.

`--select` searches case names by regex. An empty selection is an error.
`--check selected` exits zero only when every selected contract matches.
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
reported separately. See [the first ledger](LEDGER.md) for scope and gaps.
