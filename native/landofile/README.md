# Landofile load

`load(input) -> LoadReport` is the only public native disk-to-document entry.
Ops and this package consume `LoadScoped` from that report. The planner workstream
still owns its own `LoadScoped` copy (`document`, `source`, `raw_document`); keep
this side additive until that owner moves. Callers do not parse YAML, merge
layers, or evaluate load-phase expressions themselves. The CLI
`landofile load DIRECTORY` prints the document JSON on success and a tagged
error on refusal.

Replacement and candidate inputs are blocked until those write workflows
land. On-disk load reads `.lando.yml` and overlay layers under the app root.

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
