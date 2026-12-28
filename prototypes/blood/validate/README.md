# Layered Landofile validation experiment

Use only disposable, trusted fixtures. This standalone native command checks a small
authoring subset. Success says nothing about whether Lando can run an app safely.
There is no production CLI integration.

## Reproduce

Use Blood 0.0.26 and Clang 16+ on PATH. The package manifest and lock pin
[Blood YAML](https://github.com/anomalyco/blood/tree/5e39bf1df33b6f948a10ad29dc8060682bf0233d/pkg/yaml)
to the compiler release commit and content hash. The first fetch needs network
access. Blood YAML is [MIT licensed](https://github.com/anomalyco/blood/blob/5e39bf1df33b6f948a10ad29dc8060682bf0233d/LICENSE)
by Anomaly (2026). Preserve that license and the compiler runtime notices if
redistributing a build. No external source or binaries are vendored here.

From the repository root with workspace dependencies installed for the SDK comparison:

```sh
cd prototypes/blood/validate
sh ../completion/prepare.sh
../plugin/prepare.sh
blood pkg fetch
blood --frozen check
blood --frozen test
blood lint
blood --frozen build validate.main -o ./validate
fixture=$(mktemp -d)
printf 'name: sample\nservices:\n  web:\n    type: nginx\n    port: 80\n' > "$fixture/.lando.yml"
printf 'services:\n  web:\n    port: 8080\n' > "$fixture/.lando.local.yml"
./validate "$fixture"
bun compare.ts ./validate
```

The two-file example prints the winning key positions without scalar values.

```text
OK layers=2 services=1
name .lando.yml:1:1
services.web.type .lando.yml:4:5
services.web.port .lando.local.yml:3:5
```

## Contract and limits

- Supply one explicit directory. Following [Lando's layout](../../../landofile/src/traversal-policy.ts)
  and [SDK precedence](../../../sdk/src/landofile/layer-order.ts), read existing
  `.lando.base.yml`, `.lando.dist.yml`, `.lando.upstream.yml`, `.lando.yml`,
  `.lando.local.yml`, then `.lando.user.yml`. No upward discovery.
  Each layer must pass before a later one can replace its fields. Services
  merge by key. A later scalar replaces its value and origin together.
- Reuse `validate.directory(root)` for discovery or fold `validate.overlay(move doc, file, text)`
  from `validate.empty()` in precedence order. The returned document retains decoded
  scalar text in memory. The CLI prints field paths including service identifiers,
  so only use non-sensitive fixture names.
- Accept block mappings with one simple key per line. Check optional nonblank
  string `name`, service `type` strings and integer `port` from 1 through 65535.
  Service keys are lowercase ASCII letters, digits and internal hyphens, starting
  with a letter, up to 63 bytes. No plugin or service availability checks.
- Exit 0 on subset success. Exit 1 reports the first YAML or schema error,
  including duplicate keys or the specific misspellings `servcies` and `imgae`.
  Exit 2 covers usage, input failure and unsupported forms, including other
  fields, TypeScript layers, tags, anchors, flow maps and ambiguous scalar forms.
  YAML syntax failures can precede subset checks. Blood provides parser marks.
  Schema positions come from matching block keys to physical lines in traversal
  order. General YAML, quoting, aliases and expression semantics remain unverified.
- Limit each regular file to 64 KiB, depth 12 and 4096 YAML nodes. The final
  component is opened read-only, nonblocking and without following symlinks.
  The caller supplies a stable directory. Parent paths, directory listing size,
  concurrent changes and recovery generations lack Lando's production protections.
  No includes, module evaluation, recipes, plugin loading, environment expansion,
  provider calls, secret handling, final schema validation or planning.

## Evidence

`compare.ts` creates temporary fixtures and runs the native command and a Bun
subprocess calling the repository SDK's `parseLandofile`, `decodeLandofileLayer`
and `mergeLandofiles`. Twelve cases compare exit status and normalized success
paths or first error tag and position. SDK schema coordinates are inferred from
unique fixture keys and winning origins from distinct scalar lines. Parser
positions come directly from SDK diagnostics. The harness assigns the SDK exit
status. Four additional cases only check native refusal. Fixture sources are
named in the script.

On Linux x86-64, Bun 1.5.0 and Blood 0.0.26 with Clang 19, the six-layer case
measured 2.749 ms native and 395.267 ms SDK on first invocation. Median wall
times over 11 further fresh processes were 1.688 ms and 364.503 ms respectively.
The cold measurement includes startup with uncontrolled OS caches. Warm repeats
can reuse filesystem caches. The SDK measurement includes Bun and source imports.
This comparison covers only these fixture outcomes. It cannot predict compiled
Lando speed or the cost of complete validation.
