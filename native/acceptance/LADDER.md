# Parity ladder

The ladder is the common measure of how far the native binary has replaced each
real application. It owns one corpus, one normalization contract and one result
format so the config, planner, provider, router and CLI workstreams compare the
same apps.

## Commands

```sh
# 1. Materialize the common corpus and reference oracles (83 apps).
native/acceptance/ladder corpus \
  --out /tmp/opencode/acceptance/corpus \
  --recipes-from "$HOME/projects/core4-worktrees/bl-oracle/recipes/apps"

# 2. Merge stage results. JSON is on stdout; the short table is on stderr.
native/acceptance/ladder run --corpus /tmp/opencode/acceptance/corpus \
  --out /tmp/opencode/acceptance/corpus/ladder.json

# Run the four registered adapters against binaries from chosen branches.
native/acceptance/ladder run --corpus DIR \
  --binary document=/path/to/landofile \
  --binary plan=/path/to/planner-tool \
  --binary requests=/path/to/provider_dev \
  --binary lifecycle=/path/to/lando

# A single stage result can also be supplied directly.
native/acceptance/ladder run --corpus DIR \
  --stage-result document=config-result.json --table
```

`corpus` copies the 28 bundled recipe apps plus 55 extended applications from
`native/acceptance/ladder-cases.json` (real `docs/guides/**` fixtures and one
`starters/static-site` app). It writes `corpus.json` and one
`reference/<app>.json` per app by running
`native/acceptance/oracle/plan.ts` from this bootstrapped worktree. Each app
entry records its absolute `path`, per-app oracle `home`, `reference` file,
`reference_ok`, `tags` and `root_tokens`. The starter case copies
`starters/static-site/files/` and uses the static fixture Landofile because the
starter itself has no `.lando.yml`.

Every command that runs `plan.ts` redirects stdout to a file. Bun 1.5 piping a
plan larger than the pipe buffer can leave stale bytes before the JSON.

## Result format

A stage result is one JSON object:

```json
{
  "schema": 1,
  "stage": "document",
  "candidate": {"name": "config branch", "commit": "..."},
  "entries": {
    "recipe/hugo": {"status": "equal", "normalized_sha256": "..."},
    "ext/node--node-inference": {
      "status": "different",
      "detail": "one field differs",
      "differences": [{"path": "name", "expected": "x", "actual": "y"}]
    }
  }
}
```

`stage` is one of `document`, `plan`, `requests`, `lifecycle`. Statuses are
`equal`, `different`, `absent`, `error` and `skipped`. An app with no entry is
`absent`. Adapter entries add `classification`: `equal`, `wrong-exit-0`,
`refused-by-name` (nonzero structured refusal naming an unsupported feature),
`error-nonzero`, `absent`, or `adapter-error`. The ladder table prints
`wrong-exit-0` first, then `refused-by-name` and `equal`. The ladder reports `equal` counts per stage and the furthest stage per
app: an app's `furthest` advances through the ordered stages while each stage
is `equal`. Nothing exists yet on a stage with no adapter, so counts are
truthful zeros rather than credit.

## Plugging in a workstream

Four adapters are registered in `native/acceptance/ladder.d/`: `document`
(`landofile load DIR`), `plan` (planner oracle stdin), `requests` (`provider_dev`
through `oracle/tap.py`) and `lifecycle` (`lifecycle.py`). Each takes the binary
under test with `--binary PATH`, which `ladder run --binary [STAGE=]PATH`
forwards. `requests` uses `--reference-dir`/`LANDO_LADDER_REFERENCE_REQUESTS`
and `--socket`/`LANDO_LADDER_ENGINE_SOCKET`; `lifecycle` uses
`--engine-home`/`LANDO_LADDER_ENGINE_HOME`. Missing binaries are reported as
`error`; missing capture inputs or profiles are `absent` with the reason named,
never `skipped`.

A workstream can also register its own entry in
`native/acceptance/ladder.d/<stage>.json` (or pass `--adapter-dir DIR`):

```json
{
  "stage": "document",
  "owner": "config",
  "candidate": {"name": "blood-ws/config", "commit": "<sha>"},
  "command": ["python3", "native/config/compare-ladder.py"],
  "arguments": ["--format", "json"]
}
```

The ladder runs `command + arguments + ["--corpus", <corpus.json>, "--out", <tmp>]`
from the repository root. The command writes the result JSON above. A file
containing a complete result object (`schema`, `stage`, `entries`) is also
allowed in place of a manifest. `--results-dir DIR` reads `document.json`,
`plan.json`, `requests.json` and `lifecycle.json` from `DIR`. If an adapter
fails, every app in that stage becomes `error` with the failure detail rather
than crashing the ladder.

Expected homes, planned server side:

| Stage | Owner | Comparison input |
|---|---|---|
| `document` | config | candidate resolved document vs `reference/<app>.json` `document` |
| `plan` | planner | candidate `AppPlan` vs `reference/<app>.json` `plan` |
| `requests` | provider | candidate engine HTTP requests vs reference request replay |
| `lifecycle` | provider / acceptance | live lifecycle judge pass per app |

`ladder_lib.py` exposes `normalize`, `compare`, `fingerprint`,
`merge_entries` and `summarize` for Python-based adapters.

## Normalizer

`normalize(value, roots)` replaces only:

- literal host roots supplied as `(literal, token)` pairs, longest first;
- `resolvedAt` and `timestamp` values that are ISO-8601 strings or
  `{"epochMilliseconds": number}` objects, with `<TIMESTAMP>`;
- a 64-hex string under `sourceIdentity`, `certificateDigest` or
  `certificateSourceIdentity`, with `<CERTIFICATE_DIGEST>`.

Everything else is kept byte-for-byte in the canonical JSON, including owner
keys, content digests, provenance SHA-256 values, UUIDs and arbitrary ISO-like
text in other fields. `native/acceptance/test_ladder.py` proves this.

## Extended corpus

`ladder-cases.json` has 55 extended applications beyond the 28 recipes. It
covers every flag category (compose, routes, tooling, events, includes,
overrides, envfile, multi-service) and 54 concrete service type strings from
the repository's real fixtures, plus the static-site starter.
