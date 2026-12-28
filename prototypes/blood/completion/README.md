# Blood completion experiment

Linux x86-64, Blood 0.0.26 and Clang 19. The binary answers individual shell
requests without Bun, plugin loading, cache writes or provider calls. It has
no command execution path. Use disposable fixtures only.

## Build and check

Use a checkout with Bun dependencies and codegen available (the install and
codegen stages of `bun run bootstrap`). From this directory run

```sh
sh prepare.sh
../plugin/prepare.sh
blood pkg fetch
blood --frozen check && blood --frozen lint && blood --frozen test
blood --frozen build completion.main --release -o /tmp/blood-complete
/tmp/blood-complete __internal:complete 1 bash 1 lando star
python3 test.py /tmp/blood-complete
python3 test.py /tmp/blood-complete ../../../core/dist/lando
python3 bench.py /tmp/blood-complete ../../../core/dist/lando
```

Preparation derives ignored `catalog.blood` from Lando's default command
catalog, bundled descriptors, flag table and descriptions. It pins the
reference version `4.0.0-dev+c16b33879` from base `c16b33879`. Build the
reference at that base. For these CLI-only checks the repository's
`stubContainerHelperDir()` from `core/test/build/fixtures/container-helper-stubs.ts`
can supply `LANDO_CONTAINER_HELPER_DIR` to `bun run build` in core.
The benchmark needs GNU time (override with `--time PATH`).

## Interface and limits

Feed `completion.run(args: Vec<str>) -> u8` argv **without** the executable.
It needs `std.sys.Stdio`, `Env` and `Fs`. The standalone entry passes
`std.os.args()`. The version identifies the reference. Help describes only
this experiment. Other top-level commands exit 2. Protocol errors exit 1.

Protocol 1 accepts bash, zsh, fish and powershell. The supported subset
includes command prefixes with colon and short aliases, leading global flag
names and attached choices, start formats, exec's first service and file
fallback, logs/ssh service flags and app:config get services. Other cursor
contexts can give incomplete or empty replies. No installed plugins, custom
configuration, alias overrides, arbitrary flag parsing or shell installation.

Discovery checks the current directory and 64 parents, stops at .lando.stop
after checking layers, and excludes global and scratch under an explicit
absolute LANDO_USER_DATA_ROOT. Symlinks and stat errors conservatively count
as markers, so dangling or directory links may differ from Lando. Supply
canonical, trusted fixture paths. No platform root discovery or concurrent
writer guarantees.

## Cache boundary

Lando's LCAC v26 payload uses Bun serialization. Native code treats the
original alone as unproven. The optional offline `project.ts` adapter calls
Lando's cold reader and exports a separate, create-only file. See `setup`
and `refresh` in test.py for isolated roots, the version define and exact
invocation. Only the test harness asks compiled Lando to refresh its own
fixture cache. Keep the projection outside the app and pass its absolute
path as BLOOD_COMPLETION_INDEX and the exporter's returned digest as
BLOOD_COMPLETION_SHA256 through a trusted environment.

Blood checks that digest, version, app and cache/data roots, source and
tooling commands.bin byte hashes and nanosecond mtimes. Inputs are regular
files (64 KiB projection, 1 MiB each for source and cache). Only a single
.lando.yml without lock, local includes, referenced files, scripts, environment
dependencies, version constraints or recorded data identity is supported.
The only allowed project file dependencies are absent package.json and
.yarnrc.yml. Missing, changed or rejected inputs hide app metadata. Use this only as
a fixture bridge. It provides no production cache or distribution guarantees.

## Historical Linux x64 run of the standalone completion binary

Bun 1.5.0 reference with helper stubs. Blood binary 461,208 bytes, Lando
275,954,192 bytes. First outside-app `li` with separate empty homes took
1.981 and 163.657 ms respectively. No OS cache flush. Each row uses three
warmups then 40 new processes per binary in alternating order, including
Python launch and pipe capture. RSS is the maximum of three additional
GNU time samples. Cache preparation and projection are excluded.

| Request | Blood p50 / p95 ms | Lando p50 / p95 ms | Peak KiB Blood / Lando |
| --- | --- | --- | --- |
| --version | 2.574 / 6.724 | 28.166 / 38.764 | 948 / 27932 |
| --help (different output) | 2.278 / 10.591 | 63.804 / 95.959 | 960 / 36124 |
| li outside | 3.876 / 7.511 | 80.974 / 100.762 | 1076 / 40104 |
| li missing | 3.629 / 10.266 | 76.293 / 94.021 | 1076 / 40668 |
| li fresh | 3.270 / 5.735 | 88.474 / 113.786 | 1084 / 41696 |
| logs --service fresh | 3.751 / 8.830 | 95.410 / 138.250 | 1076 / 42588 |
| li stale | 3.685 / 8.087 | 87.280 / 125.096 | 960 / 41824 |

Only this slice was measured. Full CLI size and help timings cover very
different functionality. The results say nothing about provider workloads.
