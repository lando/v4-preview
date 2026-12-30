# Landofile load

`load(input) -> LoadReport` is the native disk-to-document entry. Ops and
planner consume the report; they do not parse YAML, merge layers, or evaluate
load-phase expressions themselves. The CLI `landofile load DIRECTORY` prints
the document JSON on success and a tagged error on refusal. Its entrypoint
is `landofile_cli.main`; library consumers depend only on `landofile`.

Replacement and candidate inputs are blocked until those write workflows
land. On-disk load reads `.lando.yml` and overlay layers under the app root.

Successful loads also return `input_snapshot`. Use `FromDirectory` when the
starting directory is not already a proven app root; the snapshot then includes
the directories searched before finding the app. The proof covers layer and
include bytes and file identity, discovered layer names, and load-time host
environment inputs. It is process-local: do not serialize it to a receipt or
command cache. Call `inputs_unchanged` immediately before using the load to
publish a cache, grant trust, or act on the app. A changed, missing, or
unreadable input invalidates the proof; reload rather than using the old result.

## LoadReport

| Outcome | Meaning |
| --- | --- |
| `Ready(LoadScoped)` | Strict decode succeeded. |
| `Invalid { issues }` | Authored problems. One issue keeps that tag; several `LandofileValidationError` values keep that tag; mixed or other multi-issue sets wrap as `LandofileLoadError`. |
| `Blocked { gaps }` | Missing host facts or unsupported constructs. Not a document error. |

`Issue.path` is `Vec<PathPart>` (`Key` / `Index`). Convert to dotted text only
when printing. Line and column `0` mean unknown.

## LoadScoped

The document is an ordered JSON tree after strict decode, not a second typed
codec.

- `dependencies` names host environment keys actually read (`HostEnvironment`)
  and layer files (`LocalFile` with a sha256 digest).
- `pending` holds `{{ }}` sites that are not load-phase. Phases:
  - `Load` — `recipe` and `env` (evaluated during load)
  - `Identity` — `app`, `router`, `secrets`
  - `Service` — `service` / `services`
  - `Invoke` — `vars`, `args`, `flags`, `event`, `item`, `key`, `raw`, `task`
- Loader-only load does not prompt. `{{ env.NAME }}` with `NAME=set` in the
  process environment becomes the string `set`. Missing env is
  `ConfigExpressionError`. Approval of env, secrets, and commands is later,
  at plan or start.

## Secrets

`${secret:NAME}` at a binding or grant site becomes `SecretRef` (whole value)
or `BoundText` (mixed text). List grants wrap as `{source: SecretRef}`.
Lowered-command sites keep the authored `${secret:...}` text. `$${` is the
three-character escape to `${`. Plain `${X}` is refused shell syntax.

Binding sites: service `environment` and `creds` passwords, top-level secret
`content`, service and build `secrets` entries / `source`, tooling `env` /
`cmds[].env` / `vars.*.env`, `toolingDefaults.env`, and event `env`.

## Includes and templates

Local includes merge per source, then one global fold, then load-phase sites,
then one strict decode. Variants must not override `.lando.local.yml`. String
lists replace; they are not keyed-merged as `depends_on`. One missing include
is `LandofileIncludeError`; two or more wrap as `LandofileLoadError`.

A leading `template: lando` line renders `if` / `for` / `{{ }}` before YAML
parse. `template: none` blanks the directive. Remote includes and TypeScript
Landofiles are tagged refusals (`LandofileRemoteIncludeUnsupportedError`,
`LandofileTypeScriptUnsupportedError`) until `blood-ws/net` and `blood-ws/sdk`.

String `recipe` or any `portforward` key is `Lando3LandofileDetected`.

## Checks

`native/acceptance/oracle/corpus.py check dist/landofile` compares every
documented example. `./test.sh` is the native gate.
