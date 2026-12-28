# Comparing compiled CLIs on Linux x64

This experiment tests a narrow contract with harmless fixtures. Use trusted builds on an isolated machine with Bun 1.5.0, a C compiler and executable temporary storage. The runner creates a temporary app per case and binary, runs from a nested directory, supplies fresh Lando roots and HOME, disables telemetry and passes no inherited credentials. It does not sandbox the binaries. No setup, container, plugin installation or provider workload is needed.

## Reproduce

From the repository root, use the official Linux x64 release as a reproducible distribution baseline. Its source is `4b659a8da8a4a64f45d9335d588fdab87f9a0e1b`, which predates the experimental branch point. Verify the SHA-256 before execution.

```sh
work=$(mktemp -d)
curl -fLsS https://github.com/lando/v4-preview/releases/download/v4.0.0-dev.2212/lando-linux-x64 -o "$work/lando" &&
  echo "25fd2622fa02f7595fbefbd1869c99dfe54df7ba8795ad2253ba3f5f74219c44  $work/lando" | sha256sum -c - &&
  chmod 700 "$work/lando"
bun prototypes/blood/bench/compare.ts --baseline "$work/lando" --samples 50 > "$work/baseline.json"
bun prototypes/blood/bench/compare.ts --baseline "$work/lando" --candidate "$NATIVE" \
  --case completion --case missing --samples 50 > "$work/paired.json"
```

Set `NATIVE` to the compiled candidate path. The current native CLI cannot refresh app indexes. Use [the workspace benchmark](../README.md) with the source-matched baseline for separate projected-index measurements. Repeat `--payload FILE` for every required detached candidate executable, private library or data file and `--optional FILE` for each optional item such as an authoring kit. Inventory files exactly once. The runner cannot infer omissions or detect whether a payload is needed. Report the raw total and sum of individually gzip-9 compressed sizes of required files, plus optional files separately. The published baseline embeds its authoring kit and helpers. External system dependencies, archive metadata and filesystem allocation are outside these figures. An isolated subset's size cannot predict a full release.

For a source-matched reference, use a separate clean checkout of `c16b33879e8ca98fe96f3db559b0d62e00a046ca` with the pinned Bun. Run `bun run bootstrap` there. If only the helper cache is missing after successful installation and codegen, the repository's compile-only fixtures allow these provider-free probes.

```sh
stub=$(bun -e 'import {stubContainerHelperDir} from "./core/test/build/fixtures/container-helper-stubs.ts"; console.log(await stubContainerHelperDir())')
(cd core && LANDO_CORE_VERSION=4.0.0-dev+c16b33879 LANDO_CONTAINER_HELPER_DIR="$stub" bun run build)
sha256sum core/dist/lando
```

Supply that build to the experiment via `--baseline /path/to/core/dist/lando --source-sha256 DIGEST`. The runner checks the supplied digest and version stamp. The operator must verify the checkout and build provenance. A fixture build excludes real helper bytes and must never be distributed or used for provider work.

## Acceptance gate

Omit `--case` to require all cases. Each selected case must pass before timing, then pass again at every warmup and sample. A nonzero exit, stderr, wrong output or modified app rejects the run. No partial report is printed. Select individual supported cases explicitly and identify all omitted or unsupported cases in the report. The same argv and expected result apply to both targets. A candidate that needs another SDK or protocol must be measured separately until a reviewed adapter can demonstrate a comparable result.

| Case | Evidence required |
| --- | --- |
| completion | Real Bash Tab request for `star` offers only `start`, including its description. |
| missing | `gree` has no result without an index, even with an authored task. |
| fresh | Each binary first runs its own `app:cache:refresh`. Tab offers `greet` with its description. The task never runs. |
| stale | Confirm the fresh response, then rename the authored task. Tab must suppress the old candidate. |
| discovery | Tab must find an app-local plugin command from its manifest alone. Loading the entry leaves a marker and fails the gate. |
| config | `app:config --source merged` must preserve one base environment key, override another and add a local key. Compare the entire parsed JSON envelope. |
| plugin | Dispatch an app-local API 4 command returning a fixed string. Check the entire JSON envelope. This includes plugin startup and one invocation. |

Completion checks compare exact bytes and verify that all fixture files retain their contents, inode and modification time. Selecting `fresh` also probes the candidate against the same baseline-generated index at the original path before and after changing the Landofile. A valid empty reply on the fresh foreign index is reported as ignored and earns no compatibility credit. Neither binary may rewrite the index or suggest the stale task. Invalid replies fail. This probe is untimed.

The examples follow `scripts/bench-command-alias-routing.ts`, `core/test/cli/completion-protocol.test.ts`, `core/test/cli/app-config-views.test.ts` and `core/test/cli/plugin-command-help.test.ts`. These fixtures do not establish full schema validation, diagnostics, plugin isolation, arbitrary plugin compatibility or cache interoperability.

## Reading results

The first correctness invocation reports a single observation in `firstMs` outside the warm sample and records newly materialized regular file bytes under each isolated root. Fresh and stale cases already have setup state. Other cases begin with empty Lando roots. Transient files and writes outside the roots are not counted. The version check uses its own roots. No OS cache eviction is attempted.

Three additional warmups precede fresh-process measurements with warm filesystems. Paired order alternates. The tiny Linux launcher times fork through wait with a monotonic clock and reads the child's peak RSS from wait4, avoiding the large Bun driver's inherited high-water mark. A zero RSS reading makes that summary unavailable. RSS is per process, not an aggregate process tree. JSON contains raw samples and nearest-rank p50 and p95. Use at least 50 samples and repeat on an idle host before interpreting differences. Record the candidate revision, compiler version, optimization flags and linkage with the report. A shared Linux VM run says nothing about macOS, Windows or production provider latency.
