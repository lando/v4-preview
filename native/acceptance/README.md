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
| `prior` | 993 | 325 | 240 | 668 |
| `next` | 146 | 146 | 115 | 0 |
| `all` (default) | 1,092 | 424 | 309 | 668 |

The slice repeats the original general CLI, completion, discovery and recipe
cases plus 52 additions. These exercise five shell scripts, eight cursor
positions, seven cache workflows, fourteen output/help/error cases, five
authored config views, five validation cases and eight bundled template
descriptions. It skips the remote template list and uses pipes throughout.
An empty cursor word is preserved by splitting quoted argv with `shlex`.
No shell evaluates the commands.

`functional_cases` excludes every `marker/` probe. `contract_counts` also
groups the 204 help spellings by canonical owner and both valid config
validation spellings together. Each selector groups three formats per source.
Direct, alias and JSON plugin help group by installation scope. Other
non-marker cases count once, including separate JSON and text metadata.
All spellings must pass for a group to pass. A successful subset is partial.
These are specific behaviors, never certification of a complete command.
`marker_layouts` breaks down ten projected filename sets. Use
`legacy_counts` and `legacy_functional_cases` to compare the original
denominators even on larger runs. `prior_993` preserves the first expansion.
Unselected cases remain in the report.

### Authored config and installed metadata

Use `--suite next --check selected --samples 1` with a new output directory
for functional verification. It includes 47 earlier JSON metadata, authored
view and validation cases. The 99 additions exercise the following.

- 36 raw and merged selectors from the pinned `selector-quoted-key` guide
  Landofile, from a nested directory. Arrays, quoted keys and numeric keys
  exercise JSON, YAML and text. Only merged text for the absent key and
  out-of-range index expects empty stdout and stderr with exit 0.
- Ten strict validations pair valid and invalid cron, Git locator, probe URL,
  deprecation URL and version range strings. Invalid inputs require the
  correct issue path or the range parse diagnostic. `strict_false_acceptance`
  flags invalid inputs exiting 0. An inconclusive native refusal still fails.
- Text listing of 28 bundled recipes and individual text descriptions for
  all 28 recipes and eight templates. No remote template list is requested.
- Sixteen installed plugin cases using disposable system, user and app
  registries. The reference loads a synthetic descriptor for direct help.
  Its command body throws if invoked. The workflow removes the app registry
  entry between invocations and checks completion and all-command help again.
  It leaves the package files present. No plugin installation command runs.

New commands must preserve the app and any installed fixture registry and
package. Each read-only snapshot includes metadata, regular-file SHA-256
digests and symlink targets. The gate still compares exact app trees and
streams. Reported harness hashes identify driver source
files. Record the build revision, toolchain and helper origin with the report.

### Supplemental lint host regressions

Use the same pinned source, reference and staged binary as above. Choose
a new output directory for each profile. For the generic Linux x64 package
add `--candidate-entry lando-linux-x64`.

```bash
python3 -B "$harness/lint_hosts.py" "$lab/source" "$lab/reference" "$stage" "$lab/lint-hosts"
```

These 39 probes have **no effect on the 424 functional cases**, grouped
contracts, marker probes, timing or release verdict. They use isolated
synthetic environment variables only. Each side receives the same paths
in a fresh fixture. Exact comparison covers exit, stdout and stderr. A
snapshot checks that neither side modified the fixture, including the home,
cache and plugin roots. The report records stream digests and saves the
bytes in `streams/`.

- **27 parity cases** require exact lint results. The six original guide
  projections run with and without `TERM=xterm`. A minimal demo checks
  the baseline, TERM, PWD and USER individually and together, each of the
  four Lando roots as an existing empty directory, all four together and
  the combination with all three environment variables. Empty roots are
  created in the disposable fixture and verified canonical and empty
  before invocation. Four additional positive cases use the Node app in the
  same host environments as the policy controls with no overrides. A
  refusal still fails this group.
- **12 policy controls** use a Node app under the baseline, TERM alone,
  an empty cache root and the combined setting. Each tests an invalid
  router port, malformed disabled-plugin setting and valid setting disabling
  the Node service plugin. The reference must return the relevant config
  error or a service violation respectively. Exact matches and explicit
  safe refusals are counted separately. Only an unchanged fixture, exit 2,
  empty stderr and the exact native unsupported JSON qualify as a safe
  refusal. Reporting valid on these fixtures fails the policy check.

A zero exit requires all 27 parity matches, all 12 policy controls handled
safely, intact stages, correct Blood notices and unchanged harness sources.
A successful policy check alone grants no parity credit.

### Provider evidence

```bash
python3 -B "$harness/provider_plan.py"
python3 -B "$harness/provider_plan.py" --synthetic
```

The first command verifies the pinned guide and fixture digests and prints
14 assertions and cleanup. The second requires a Git checkout. It reads the
explicit member list in `native/provider/workspace.blood`, stages tracked
top-level Blood, C and header files from those flat packages and copies the
pipe suite into a fresh temporary directory. Missing members, unsafe paths
and symlinked inputs fail staging. Build directories and untracked generated
sources stay out. Blood 0.0.26 runs a frozen workspace check before building
`fixture.main` with Clang 19. GNU readelf checks for a direct libcurl
dependency. It runs the existing provider tests over pipes. They
exercise synthetic request order, simulated state, failure and rollback.
The test fixture is outside both install manifests. No result from this
command can satisfy `provider_lifecycle`.

The differential inventory includes `lifecycleTest`, the existing guide
engine's rendered test as inert text. The driver requires its live opt-in,
socket guard, e2e context and cleanup. There is **no live runner** here.
A future opt-in job must meet all of these conditions.

1. Require explicit authorization for that run, real helpers, independent
   disposable local engines with empty storage and isolated homes. Never
   discover or inherit a host socket. Reject preexisting resources.
2. Generate only `app-lifecycle/real-provider-loop` from the pinned guide.
   The upstream test uses `LANDO_GUIDE_E2E`, `LANDO_TEST_PODMAN_SOCKET` and
   `LANDO_SCENARIO_E2E_BINARY`. Bind each side to its own job-owned socket
   and staged absolute binary. Verify executed hashes and reject skips.
3. Require all 14 assertions on both sides. Capture exact exit, both raw
   streams, app state, engine inventory and volume state after each step.
   Verify running and stopped services, restart, retained data, repeated
   destroy and final deletion. Preserve any differing IDs or timestamps in
   evidence. Passing guide regexes alone cannot establish byte parity.
4. Run the fixture cleanup finalizer even on failure or timeout. Verify no
   leftover resources, dispose of both engines and recheck stage manifests.
   Any missing evidence, cleanup failure or wrong target blocks the job.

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
unchanged, including cache metadata and file bytes.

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
notices verify and both stages and harness sources remain unchanged. This can pass for a focused
selection while contracts remain partial and release stays blocked.
Default release mode exits one for any mismatch, execution or reference
error, missing evidence, unselected case or failed performance check.
Unexpected reference exits and unexpected empty responses fail controls.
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
